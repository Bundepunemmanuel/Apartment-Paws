// Image QA — Agent 6 of 7 (Apartment Paws — Blind Photo Inspector)
// Uses Gemini Vision as the primary inspector because Groq's qwen/qwen3.8-27b
// falsely hallucinates 4-panel vertical collages on single 1000x1500 portrait photos.
// Enforces explicit panel_count === 1, species accuracy, clean home setting,
// physical plausibility, AI anatomy checks, and smart top/bottom text placement.

import { STATUS, CATEGORY_VISUAL_FAIL_RULES } from '../config.js';
import { logRun } from '../lib/log.js';
import { askGeminiVisionForJSON } from '../lib/gemini.js';
import { fetchWithRateLimitRetry, parseJSONLoose, requirePlainObject } from '../lib/groq.js';
import { loadImageBase64 } from '../lib/storage.js';
import { enqueueForReview, recordTopicError } from '../lib/usage.js';

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_FALLBACK_VISION_MODEL = 'qwen/qwen3.8-27b';
const MAX_ATTEMPTS_BEFORE_HUMAN_FLAG = 2;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runImageQA(env, { batchSize = 5 } = {}) {
  const { results: pending } = await env.DB
    .prepare(
      `SELECT t.id, t.title, t.category_slug, pc.visual_spec, pc.qa_attempts
       FROM topics t JOIN page_content pc ON pc.topic_id = t.id
       WHERE t.status = ? ORDER BY t.id ASC LIMIT ?`
    )
    .bind(STATUS.QA_PENDING, batchSize)
    .all();

  const summary = [];

  for (const topic of pending || []) {
    try {
      const result = await qaOne(env, topic);
      summary.push({
        id: topic.id,
        title: topic.title,
        provider: result.provider,
        pass: result.pass,
        gates: result.gates,
        issues: result.issues.join('; ') || '(none)',
        text_position: result.textPosition,
        reason: result.reason,
        outcome: result.outcome,
      });
      await logRun(env, 'image_qa', topic.id, 'ok', `${result.outcome} (${result.provider}): ${result.reason}`);
    } catch (err) {
      const stuck = await recordTopicError(env, topic.id, 'image_qa', err.message);
      summary.push({ id: topic.id, title: topic.title, error: err.message, stuck });
      await logRun(env, 'image_qa', topic.id, 'error', err.message);
    }
    await sleep(4000);
  }

  return summary;
}

function evaluateVerdict(raw) {
  const v = requirePlainObject(raw, 'Image QA verdict');
  const panelCount = Number.isFinite(Number(v.panel_count)) ? Number(v.panel_count) : 1;
  const subjectMatch = v.subject_match === true;
  const hasTextOrLogo = v.has_text_or_logo === true;
  const hasUiArtifacts = v.has_ui_artifacts === true || panelCount > 1;
  const hasBadQuality = v.has_bad_quality === true;
  const hasCategoryViolation = v.has_category_violation === true;
  const hasPersonalInfo = v.has_personal_info === true;

  const pass =
    panelCount === 1 &&
    subjectMatch &&
    !hasTextOrLogo &&
    !hasUiArtifacts &&
    !hasBadQuality &&
    !hasCategoryViolation &&
    !hasPersonalInfo &&
    v.pass === true;

  const issues = Array.isArray(v.issues) ? v.issues.filter((i) => typeof i === 'string' && i.trim()) : [];
  if (panelCount > 1) issues.push(`multi-panel collage (${panelCount} panels)`);
  if (!subjectMatch && !issues.length) issues.push('subject_match=false');
  if (hasTextOrLogo) issues.push('visible text/logo/watermark');
  if (hasUiArtifacts && panelCount <= 1) issues.push('screenshot UI or collage borders');
  if (hasBadQuality) issues.push('blurry/cartoon/anatomy/object defect or distressed animal');
  if (hasCategoryViolation) issues.push('wrong species or outdoor/off-topic scene');
  if (hasPersonalInfo) issues.push('visible personal info');

  return {
    pass,
    panelCount,
    gates: {
      panel_count: panelCount,
      subject_match: subjectMatch,
      has_text_or_logo: hasTextOrLogo,
      has_ui_artifacts: hasUiArtifacts,
      has_bad_quality: hasBadQuality,
      has_category_violation: hasCategoryViolation,
      has_personal_info: hasPersonalInfo,
    },
    issues: Array.from(new Set(issues)),
    textPosition: v.text_position === 'top' ? 'top' : 'bottom',
    reason: typeof v.reason === 'string' && v.reason.trim() ? v.reason.trim() : '(no reason given)',
  };
}

async function qaOne(env, topic) {
  const imageBase64 = await loadImageBase64(env, topic.id, 'hero');
  if (!imageBase64) {
    throw new Error('No stored hero image found for QA');
  }

  const categoryRule = CATEGORY_VISUAL_FAIL_RULES[topic.category_slug] || '';
  const systemPrompt = `You are a strict, BLIND visual QA inspector for Apartment Paws, a practical dog and cat apartment lifestyle site. Judge ONLY what is visible in the pixels.

NOTE ON PHOTOS: This image comes from either a real stock photo library or editorial AI photography. It does NOT need to show a brand-specific gadget or cleaning tool (like a broom or spray). It DOES need to be ONE single, crisp, inviting photograph of the right pet species (dog vs cat) inside a plausible cozy home/apartment setting matching the article topic.

Inspect ALL gates honestly:
1. "panel_count" (integer) — Count how many separate photographic frames/panels are shown in the image. A normal single photograph is 1. A 2x2 grid is 4. A side-by-side split is 2. Return 1 for a continuous single photo with no white dividing borders.
2. "subject_match" (true/false) — Is this a relevant, attractive photograph of the right pet inside a warm home setting (sofa, bed, rug, window, bowl, floor) for the article topic? Ignore missing minor tools/gadgets, EXCEPT for feeding-mat/bowl articles which must show food/water bowls or actual feeding context (not just an empty tray).
3. "has_category_violation" (true/false) — Check this board rule strictly: ${categoryRule} Return true if violated (wrong species, wild animal, outdoor street/alley scene, unsanitary mess).
4. "has_text_or_logo" (true/false) — Any overlaid text, stock watermark, fake gibberish packaging label, big brand logo, or caption text baked into the image. (Tiny natural collar tags or blurred background details are okay.)
5. "has_ui_artifacts" (true/false) — ANY multi-panel collage, 2x2 grid, split-screen, stacked/tiled photos, white dividing borders separating multiple pictures, phone UI overlay, black frame bars, or screenshot chrome. Return true if panel_count > 1.
6. "has_bad_quality" (true/false) — Blurry, low-res, cartoon/illustration/3D render, sterile pure-white cutout/isolated studio background with no room context, physically nonsensical AI objects (e.g. floating clear plastic boxes, melted furniture, impossible ledges), ANY AI anatomy defect (extra legs, merged/melted paws, crooked/duplicated ears or tail, deformed snout/eyes), or visibly distressed/injured animal.
7. "has_personal_info" (true/false) — Any readable street address, phone number on a large tag, or personal mail.

Set "pass": true ONLY if panel_count is 1, subject_match is true, and ALL 5 negative gates (has_*) are false.
Also pick "text_position": "top" ONLY if the pet's face/head sits in the bottom third and the top third is clean space (wall, window, ceiling); otherwise choose "bottom".

Respond ONLY with JSON:
{
  "pass": true|false,
  "panel_count": 1,
  "subject_match": true|false,
  "has_category_violation": true|false,
  "has_text_or_logo": true|false,
  "has_ui_artifacts": true|false,
  "has_bad_quality": true|false,
  "has_personal_info": true|false,
  "text_position": "bottom"|"top",
  "issues": ["short phrase per problem, empty if clean"],
  "reason": "1-2 sentences describing what is literally in the photo"
}`;

  const userText = `Article title: "${topic.title}"
Board: ${topic.category_slug}
Intended mood/scene: ${topic.visual_spec || '(derive from title)'}

Inspect the pixels honestly and report any issue.`;

  let verdict = null;
  let provider = 'gemini';

  if (env.GEMINI_API_KEY) {
    try {
      const geminiRaw = await askGeminiVisionForJSON(env.GEMINI_API_KEY, `${systemPrompt}\n\n${userText}`, imageBase64);
      verdict = evaluateVerdict(geminiRaw);
    } catch (geminiErr) {
      await logRun(env, 'image_qa', topic.id, 'warn', `Gemini primary QA unavailable (${geminiErr.message}) — falling back to Groq for human-review triage`);
      provider = 'groq_fallback';
    }
  } else {
    provider = 'groq_fallback';
  }

  if (!verdict) {
    const groqRaw = await askGroqVision(env.GROQ_API_KEY, systemPrompt, userText, imageBase64);
    verdict = evaluateVerdict(groqRaw);
  }

  const posTag = `[pos:${verdict.textPosition}]`;
  let outcome;

  if (verdict.pass) {
    const autoApprove = String(env.AUTO_APPROVE_QA_PASSED || 'false').toLowerCase() === 'true';

    // Only auto-approve when Gemini (not fallback Groq) verified the pixels.
    if (autoApprove && provider === 'gemini') {
      outcome = 'passed_auto_approved';
      await env.DB
        .prepare(`UPDATE page_content SET image_qa_notes = ?, updated_at = datetime('now') WHERE topic_id = ?`)
        .bind(`AUTO-APPROVED (Gemini blind pass): ${verdict.reason} ${posTag}`, topic.id)
        .run();
      await env.DB
        .prepare(`UPDATE topics SET status = ?, updated_at = datetime('now') WHERE id = ?`)
        .bind(STATUS.APPROVED, topic.id)
        .run();
    } else {
      outcome = provider === 'gemini' ? 'passed_queued_for_review' : 'passed_groq_fallback_queued';
      await env.DB
        .prepare(`UPDATE page_content SET image_qa_notes = ?, updated_at = datetime('now') WHERE topic_id = ?`)
        .bind(`PASSED (${provider === 'gemini' ? 'Gemini blind' : 'Groq fallback — needs quick check'}): ${verdict.reason} ${posTag}`, topic.id)
        .run();
      await env.DB
        .prepare(`UPDATE topics SET status = ?, updated_at = datetime('now') WHERE id = ?`)
        .bind(STATUS.QUEUED_FOR_REVIEW, topic.id)
        .run();
      await enqueueForReview(env, topic.id);
    }
  } else {
    const newAttempts = (topic.qa_attempts || 0) + 1;
    await env.DB
      .prepare(`UPDATE page_content SET image_qa_notes = ?, qa_attempts = ?, updated_at = datetime('now') WHERE topic_id = ?`)
      .bind(`FAILED (${provider}, attempt ${newAttempts}): ${verdict.issues.join('; ')} — ${verdict.reason} ${posTag}`, newAttempts, topic.id)
      .run();

    if (newAttempts < MAX_ATTEMPTS_BEFORE_HUMAN_FLAG) {
      outcome = 'failed_retrying_new_image';
      await env.DB
        .prepare(`UPDATE topics SET status = ?, updated_at = datetime('now') WHERE id = ?`)
        .bind(STATUS.WRITTEN, topic.id)
        .run();
    } else {
      outcome = 'failed_flagged_for_human';
      await env.DB
        .prepare(`UPDATE topics SET status = ?, updated_at = datetime('now') WHERE id = ?`)
        .bind(STATUS.QA_FAILED, topic.id)
        .run();
      await enqueueForReview(env, topic.id);
    }
  }

  return {
    provider,
    pass: verdict.pass,
    gates: verdict.gates,
    issues: verdict.issues,
    textPosition: verdict.textPosition,
    reason: verdict.reason,
    outcome,
  };
}

async function askGroqVision(apiKey, systemPrompt, userText, imageBase64) {
  const res = await fetchWithRateLimitRetry(GROQ_CHAT_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: GROQ_FALLBACK_VISION_MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: [
            { type: 'text', text: userText },
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${imageBase64}` } },
          ],
        },
      ],
      temperature: 0.1,
      max_completion_tokens: 700,
    }),
  });

  if (!res.ok) {
    throw new Error(`Groq vision request failed: ${res.status} ${await res.text()}`);
  }

  const data = await res.json();
  const raw = data.choices?.[0]?.message?.content || '';
  if (!raw.trim()) {
    throw new Error(`Groq vision returned empty content (finish_reason: ${data.choices?.[0]?.finish_reason || 'unknown'})`);
  }

  return parseJSONLoose(raw);
}
