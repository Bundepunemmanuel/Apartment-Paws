// Hybrid Image Selector — Agent 5 of 7 (Apartment Paws)
// Strategy:
//   1) Free stock photos FIRST (Pixabay -> Openverse -> Wikimedia, 0 Neurons)
//   2) Cloudflare Workers AI fallback ONLY when:
//        - stock fails to find an unused on-topic photo, OR
//        - stock providers are rate-limited (429 / too-busy), OR
//        - a stock photo already failed Blind QA (qa_attempts >= 1)
// AI waterfall:
//   - Primary:  @cf/black-forest-labs/flux-2-klein-9b (768x1152 portrait, ~1,364 Neurons)
//   - Fallback: @cf/black-forest-labs/flux-1-schnell (~200 Neurons, fits when budget is low)
// Respects the 10,000 free Neurons/day budget via daily_usage in D1.

import {
  STATUS,
  DAILY_POSTING_CAP,
  HYBRID_AI_FALLBACK_ENABLED,
  MODEL_IMAGE_PRIMARY,
  MODEL_IMAGE_FALLBACK,
  IMAGE_GEN_WIDTH,
  IMAGE_GEN_HEIGHT,
  CATEGORY_SPECIES,
  CATEGORY_STOCK_FALLBACKS,
  CATEGORY_REQUIRED_PHOTO_TERMS,
  CATEGORY_AVOID_PHOTO_TERMS,
  PIN_WIDTH,
  PIN_HEIGHT,
} from '../config.js';
import { askGeminiForJSON } from '../lib/gemini.js';
import { logRun } from '../lib/log.js';
import { saveImage, base64ToUint8Array, uint8ArrayToBase64 } from '../lib/storage.js';
import {
  createStockProviderState,
  searchStockPhotos,
  downloadAndFormatStockPin,
} from '../lib/stockPhotos.js';
import {
  canAffordNeurons,
  estimateImageNeurons,
  recordNeurons,
  enqueueForReview,
  recordTopicError,
} from '../lib/usage.js';
import { PhotonImage, resize, crop, SamplingFilter } from '@cf-wasm/photon/workerd';

const SPECIES_WORD_RE = {
  dog: /\b(dog|dogs|puppy|golden retriever|corgi|terrier|labrador|bulldog|poodle)\b/i,
  cat: /\b(cat|cats|kitten|tabby|kitty|calico|siamese)\b/i,
  pet: /\b(dog|dogs|puppy|cat|cats|kitten|tabby|pet)\b/i,
};
const UNSEARCHABLE_PROP_RE = /\b(broom|vacuum|lint|roller|brush|spray|enzyme|purifier|hepa|ramp|bin|tray|snuffle|lick|mat|guard|enclosure|scraper|deodorizer|wipes|towel)\b/gi;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getTodayUsedCount(env) {
  const pubRow = await env.DB
    .prepare(`SELECT COUNT(*) AS n FROM published_pages WHERE date(published_at) = date('now')`)
    .first();
  const inflightRow = await env.DB
    .prepare(`SELECT COUNT(*) AS n FROM topics WHERE status IN (?, ?, ?)`)
    .bind(STATUS.QA_PENDING, STATUS.APPROVED, STATUS.QUEUED_FOR_REVIEW)
    .first();
  return Number(pubRow?.n || 0) + Number(inflightRow?.n || 0);
}

export async function runImageGenerator(env, { maxPerRun = 2 } = {}) {
  const usedToday = await getTodayUsedCount(env);
  const quota = Math.max(0, Math.min(maxPerRun, DAILY_POSTING_CAP - usedToday));

  if (quota <= 0) {
    return [{ info: `Daily image target reached (${usedToday}/${DAILY_POSTING_CAP}). Nothing queued this wave.` }];
  }

  const { results: pending } = await env.DB
    .prepare(
      `SELECT t.id, t.category_slug, t.title, pc.visual_spec, pc.qa_attempts, pc.image_attempts
       FROM topics t
       JOIN page_content pc ON pc.topic_id = t.id
       JOIN categories c ON c.slug = t.category_slug
       WHERE t.status = ? AND c.validated = 1
       ORDER BY (
         SELECT COUNT(*) FROM published_pages pp WHERE pp.board_slug = c.board_slug
       ) ASC,
       CASE WHEN t.source = 'scout' THEN 0 ELSE 1 END,
       t.id ASC
       LIMIT ?`
    )
    .bind(STATUS.WRITTEN, quota)
    .all();

  if (!pending || !pending.length) {
    return [{ info: `Nothing waiting for an image this wave. Daily progress: ${usedToday}/${DAILY_POSTING_CAP}.` }];
  }

  const providerState = createStockProviderState();
  const summary = [];

  for (const topic of pending) {
    try {
      const result = await selectOrGenerateImageForTopic(env, topic, providerState);
      if (result.deferred) {
        summary.push({
          id: topic.id,
          title: topic.title,
          skipped: result.reason,
          providers: result.providers,
          errors: result.errors,
        });
        await logRun(env, 'image_generator', topic.id, 'warn', `${result.reason}: ${result.errors.join('; ')}`);
      } else if (result.noMatch) {
        summary.push({
          id: topic.id,
          title: topic.title,
          skipped: 'no_stock_or_ai_image_flagged_for_review',
          providers: result.providers,
          errors: result.errors,
        });
        await logRun(env, 'image_generator', topic.id, 'ok', 'no stock or AI image available — queued for manual check');
      } else {
        summary.push({
          id: topic.id,
          title: topic.title,
          model: result.model,
          credit: result.credit || '(AI-generated)',
          query: result.searchQuery,
          neurons: result.neurons || 0,
          dimensions: `${PIN_WIDTH}x${PIN_HEIGHT}`,
          size_kb: result.sizeKb,
          storage: result.storage,
          image: [{ title: 'View fetched photo', url: `/image/${topic.id}`, snippet: result.credit || result.model }],
        });
        await logRun(env, 'image_generator', topic.id, 'ok', `${result.model}${result.neurons ? ` (${result.neurons} neurons)` : ''}, ${result.sizeKb}KB`);
      }
    } catch (err) {
      const stuck = await recordTopicError(env, topic.id, 'image_generator', err.message);
      summary.push({ id: topic.id, title: topic.title, error: err.message, stuck });
      await logRun(env, 'image_generator', topic.id, 'error', err.message);
    }
    await sleep(1400);
  }

  return summary;
}

async function getUsedStockUrls(env) {
  const { results } = await env.DB
    .prepare(`SELECT stock_photo_url FROM page_content WHERE stock_photo_url IS NOT NULL AND stock_photo_url != ''`)
    .all();
  return new Set((results || []).map((r) => r.stock_photo_url));
}

async function buildStockQuery(env, topic, species) {
  const fallbacks = CATEGORY_STOCK_FALLBACKS[topic.category_slug] || ['dog sofa', 'cat window'];
  const defaultQuery = fallbacks[Number(topic.image_attempts || 0) % fallbacks.length];
  if (!env.GEMINI_API_KEY) return defaultQuery;

  const boardMustInclude = {
    'pet-hair-sofa-protection': 'must include "sofa", "couch", "blanket", or "rug"',
    'senior-dog-joint-comfort': 'must include "bed", "rug", or "cushion"',
    'apartment-dog-enrichment': 'must include "toy", "playing", or "rug"',
    'cat-window-corners': 'must include "window", "scratching", or "sofa"',
    'mess-free-feeding-odor': 'must include "bowl", "eating", or "food"',
  }[topic.category_slug] || 'must include a concrete visible home noun';

  const requiredTerms = CATEGORY_REQUIRED_PHOTO_TERMS[topic.category_slug] || [];

  try {
    const speciesHint = species === 'cat' ? 'cat or kitten' : species === 'dog' ? 'dog or puppy' : 'dog or cat';
    const queryResult = await askGeminiForJSON(
      env.GEMINI_API_KEY,
      `Write 1 short stock-photo search query (2 to 3 simple words) for Pixabay to find a cozy vertical photo for this Apartment Paws article.

RULES:
- Must include the animal (${speciesHint}) and ${boardMustInclude}.
- NEVER drop the board's core scene word (for feeding topics, NEVER output "cat wood floor" — output "cat food bowl" or "dog eating bowl").
- NEVER include rare products or abstract words (NO broom, brush, tray, mat, ramp, purifier, enzyme, odor, quiet, enrichment, anxiety, hair, deposit, joint, comfort, renter, protection).

Title: "${topic.title}"
Visual spec: ${topic.visual_spec || '(none)'}

Respond ONLY with JSON: {"query": "..."}`
    );
    if (typeof queryResult.query === 'string' && queryResult.query.trim().length >= 5) {
      const cleaned = queryResult.query
        .toLowerCase()
        .replace(UNSEARCHABLE_PROP_RE, ' ')
        .replace(/[^a-z0-9\s]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .split(' ')
        .slice(0, 3)
        .join(' ');
      const hasRequired = !requiredTerms.length || requiredTerms.some((t) => cleaned.includes(t));
      if (cleaned.split(' ').length >= 2 && SPECIES_WORD_RE[species].test(cleaned) && hasRequired) {
        return cleaned;
      }
    }
  } catch {
    // Keep proven category fallback query
  }
  return defaultQuery;
}

async function selectOrGenerateImageForTopic(env, topic, providerState) {
  const usedUrls = await getUsedStockUrls(env);
  const species = CATEGORY_SPECIES[topic.category_slug] || 'pet';
  const attemptIdx = Number(topic.image_attempts || 0);
  const qaAttempts = Number(topic.qa_attempts || 0);

  // If a previous stock photo already failed Blind QA, jump straight to clean AI editorial generation
  const preferAiDirect = HYBRID_AI_FALLBACK_ENABLED && Boolean(env.AI) && qaAttempts >= 1;

  let stockProviders = [];
  let sawRateLimit = false;
  const stockErrors = [];

  if (!preferAiDirect) {
    const fallbackList = CATEGORY_STOCK_FALLBACKS[topic.category_slug] || ['dog sofa', 'cat window'];
    const rotationSeed = (Number(topic.id || 0) + attemptIdx) % fallbackList.length;
    const primaryFallback = fallbackList[rotationSeed];
    const secondaryFallback = fallbackList[(rotationSeed + 3) % fallbackList.length];

    const primaryQuery = attemptIdx > 0 ? primaryFallback : await buildStockQuery(env, topic, species);
    const attemptsPlan = [
      { q: primaryQuery, page: 1 },
      { q: primaryFallback, page: (Math.floor(attemptIdx / 2) % 3) + 1 },
      { q: secondaryFallback, page: (Math.floor(usedUrls.size / 30) % 3) + 1 },
    ].filter(
      (entry, idx, arr) =>
        entry.q && arr.findIndex((other) => other.q === entry.q && other.page === entry.page) === idx
    );

    let pool = [];
    let activeQuery = primaryQuery;

    for (let i = 0; i < attemptsPlan.length; i++) {
      const { q, page } = attemptsPlan[i];
      if (i > 0) await sleep(1200);

      const res = await searchStockPhotos(env, q, {
        perPage: 50,
        page,
        excludedUrls: usedUrls,
        species,
        preferredTerms: CATEGORY_REQUIRED_PHOTO_TERMS[topic.category_slug] || [],
        avoidTerms: CATEGORY_AVOID_PHOTO_TERMS[topic.category_slug] || [],
        state: providerState,
      });
      stockProviders = Array.from(new Set([...stockProviders, ...res.providers]));
      stockErrors.push(...res.errors);
      if (res.rateLimited) sawRateLimit = true;

      if (res.candidates.length) {
        pool = res.candidates;
        activeQuery = q;
        break;
      }
      if (res.rateLimited) break;
    }

    if (pool.length) {
      const offset = attemptIdx % pool.length;
      const ordered = pool.slice(offset).concat(pool.slice(0, offset));

      for (const candidate of ordered.slice(0, 5)) {
        try {
          const outputBytes = await downloadAndFormatStockPin(candidate);
          const outputBase64 = uint8ArrayToBase64(outputBytes);
          const sizeKb = Math.round(outputBytes.length / 1024);
          const saved = await saveImage(env, topic.id, 'hero', outputBase64);
          const modelTag = `stock:${candidate.provider}`;
          const stockUrl = candidate.pageUrl || candidate.downloadUrl;

          await env.DB
            .prepare(
              `UPDATE page_content
               SET image_prompt = ?,
                   image_model = ?,
                   stock_photo_url = ?,
                   stock_credit = ?,
                   image_attempts = COALESCE(image_attempts, 0) + 1,
                   updated_at = datetime('now')
               WHERE topic_id = ?`
            )
            .bind(`stock query: ${activeQuery}`, modelTag, stockUrl, candidate.credit, topic.id)
            .run();

          await env.DB
            .prepare(`UPDATE topics SET status = ?, last_error = NULL, updated_at = datetime('now') WHERE id = ?`)
            .bind(STATUS.QA_PENDING, topic.id)
            .run();

          return {
            searchQuery: activeQuery,
            credit: candidate.credit,
            sizeKb,
            model: modelTag,
            neurons: 0,
            storage: saved.storage,
          };
        } catch (err) {
          stockErrors.push(`${candidate.provider}#${candidate.id}: ${err.message}`);
        }
      }
    }
  }

  // Step 2: Smart Workers AI fallback (FLUX.2 klein 9B -> FLUX.1 schnell)
  if (HYBRID_AI_FALLBACK_ENABLED && env.AI) {
    try {
      const aiResult = await generateAiEditorialImage(env, topic, species);
      if (aiResult) {
        return aiResult;
      }
      stockErrors.push('ai_fallback: daily_neuron_budget_exhausted');
    } catch (err) {
      stockErrors.push(`ai_fallback: ${err.message}`);
    }
  }

  // Keep transient stock rate limits / daily budget caps retryable instead of cluttering Review Queue
  if (sawRateLimit || stockErrors.some((e) => /neuron_budget|429|too[- ]busy/i.test(e))) {
    await env.DB
      .prepare(`UPDATE topics SET last_error = ?, updated_at = datetime('now') WHERE id = ?`)
      .bind(
        `Temporary stock/AI limit (${stockErrors.join('; ')}) — kept in written queue for next wave`,
        topic.id
      )
      .run();
    return {
      deferred: true,
      reason: 'temporary_stock_or_neuron_limit_will_retry_next_wave',
      providers: stockProviders,
      errors: stockErrors,
    };
  }

  await env.DB
    .prepare(`UPDATE topics SET status = ?, last_error = ?, updated_at = datetime('now') WHERE id = ?`)
    .bind(
      STATUS.NEEDS_MANUAL_CHECK,
      `No stock or AI image succeeded [${stockErrors.join('; ') || '0 results'}]`,
      topic.id
    )
    .run();
  await enqueueForReview(env, topic.id);
  return { noMatch: true, providers: stockProviders, errors: stockErrors };
}

async function buildAiEditorialPrompt(env, topic, species) {
  const boardHints = {
    'pet-hair-sofa-protection': 'a calm dog or cat resting on a neat quilted oatmeal or stone-gray washable sofa cover on a linen couch in a bright modern apartment living room',
    'senior-dog-joint-comfort': 'a senior golden retriever resting comfortably on a low thick sand-colored orthopedic foam dog bed beside a woven runner rug on warm hardwood flooring',
    'apartment-dog-enrichment': 'a friendly small dog or corgi calmly interacting with a soft earth-tone fabric mat or simple rubber chew on a low-pile living room rug in soft daylight',
    'cat-window-corners': 'a tabby cat lounging in a sunlit apartment window area beside a simple sisal scratching post and warm wood flooring',
    'mess-free-feeding-odor': 'two matte cream ceramic pet bowls sitting neatly on a slate-gray lipped silicone spill tray on clean oak flooring next to a calm dog or cat in a sunlit kitchen corner',
  };
  const baseScene = topic.visual_spec || boardHints[topic.category_slug] || 'a calm pet resting inside a bright modern apartment';
  const fallbackPrompt =
    `Editorial interior lifestyle photograph of ${baseScene}. ` +
    `Warm natural window daylight, muted cream, oatmeal, warm oak wood, and sage tones, 35mm documentary camera aesthetic, crisp fur texture, shallow depth of field, calm uncluttered apartment room. ` +
    `Strictly one single photograph, no text, no brand logos, no watermarks, no packaging labels, no collage, accurate natural pet anatomy with four legs and normal paws.`;

  if (!env.GEMINI_API_KEY) return fallbackPrompt;

  try {
    const res = await askGeminiForJSON(
      env.GEMINI_API_KEY,
      `Write 1 concise photorealistic vertical lifestyle photography prompt for an editorial apartment pet magazine (warm daylight, muted oatmeal/wood/linen colors, 35mm lens).

Topic: "${topic.title}"
Board: ${topic.category_slug}
Species: ${species}
Visual cue: ${baseScene}

RULES:
- Describe ONE real, simple, clutter-free apartment scene matching the topic.
- Avoid spray bottles, printed bags, text labels, complex metal brackets, or extreme close-ups of paws.
- End with: "no text, no logos, no labels, no collage, single photograph, natural accurate pet anatomy."

Respond ONLY with JSON: {"prompt": "..."}`
    );
    if (typeof res.prompt === 'string' && res.prompt.trim().length > 25) {
      return res.prompt.trim();
    }
  } catch {
    // Use reliable deterministic editorial prompt
  }
  return fallbackPrompt;
}

async function generateAiEditorialImage(env, topic, species) {
  const prompt = await buildAiEditorialPrompt(env, topic, species);
  const primaryCost = estimateImageNeurons(MODEL_IMAGE_PRIMARY, IMAGE_GEN_WIDTH, IMAGE_GEN_HEIGHT);
  const fallbackCost = estimateImageNeurons(MODEL_IMAGE_FALLBACK, 1024, 1024, { steps: 4 });

  let rawBytes = null;
  let usedModel = null;
  let usedNeurons = 0;
  let primaryError = null;

  // 1) Try FLUX.2 klein 9B first (best magazine-grade vertical photorealism)
  if (await canAffordNeurons(env, primaryCost)) {
    try {
      const form = new FormData();
      form.append('prompt', prompt);
      form.append('width', String(IMAGE_GEN_WIDTH));
      form.append('height', String(IMAGE_GEN_HEIGHT));
      const formResponse = new Response(form);
      const aiRes = await env.AI.run(MODEL_IMAGE_PRIMARY, {
        multipart: {
          body: formResponse.body,
          contentType: formResponse.headers.get('content-type'),
        },
      });
      rawBytes = await extractImageBytes(aiRes);
      usedModel = MODEL_IMAGE_PRIMARY;
      usedNeurons = primaryCost;
    } catch (err) {
      primaryError = err.message;
    }
  }

  // 2) Fallback to FLUX.1 schnell (JSON API, ~200 Neurons — keeps daily cap flowing)
  if (!rawBytes && (await canAffordNeurons(env, fallbackCost))) {
    try {
      const aiRes = await env.AI.run(MODEL_IMAGE_FALLBACK, {
        prompt,
        steps: 4,
      });
      rawBytes = await extractImageBytes(aiRes);
      usedModel = MODEL_IMAGE_FALLBACK;
      usedNeurons = fallbackCost;
    } catch (err) {
      throw new Error(`${primaryError ? `klein-9b: ${primaryError}; ` : ''}schnell: ${err.message}`);
    }
  }

  if (!rawBytes || !usedModel) {
    if (primaryError) throw new Error(`klein-9b failed (${primaryError}) and schnell budget unavailable`);
    return null; // daily Neuron budget full
  }

  const formattedBytes = formatToPinJpeg(rawBytes);
  const outputBase64 = uint8ArrayToBase64(formattedBytes);
  const sizeKb = Math.round(formattedBytes.length / 1024);
  const saved = await saveImage(env, topic.id, 'hero', outputBase64);
  await recordNeurons(env, usedModel, usedNeurons);

  const shortModel = usedModel.split('/').pop();
  const modelTag = `ai:${shortModel}`;

  await env.DB
    .prepare(
      `UPDATE page_content
       SET image_prompt = ?,
           image_model = ?,
           stock_photo_url = NULL,
           stock_credit = NULL,
           image_attempts = COALESCE(image_attempts, 0) + 1,
           updated_at = datetime('now')
       WHERE topic_id = ?`
    )
    .bind(prompt, modelTag, topic.id)
    .run();

  await env.DB
    .prepare(`UPDATE topics SET status = ?, last_error = NULL, updated_at = datetime('now') WHERE id = ?`)
    .bind(STATUS.QA_PENDING, topic.id)
    .run();

  return {
    searchQuery: `ai-fallback (${shortModel})`,
    credit: null,
    sizeKb,
    model: modelTag,
    neurons: usedNeurons,
    storage: saved.storage,
  };
}

async function extractImageBytes(aiRes) {
  if (!aiRes) throw new Error('Workers AI returned empty response');
  if (typeof aiRes.image === 'string' && aiRes.image.length > 100) {
    const clean = aiRes.image.replace(/^data:image\/[a-z+]+;base64,/i, '');
    return base64ToUint8Array(clean);
  }
  if (aiRes instanceof Uint8Array) return aiRes;
  if (aiRes instanceof ArrayBuffer) return new Uint8Array(aiRes);
  if (typeof aiRes.getReader === 'function' || typeof aiRes.arrayBuffer === 'function') {
    const buf = await new Response(aiRes).arrayBuffer();
    if (buf.byteLength > 100) return new Uint8Array(buf);
  }
  throw new Error('Unsupported Workers AI image response format');
}

function formatToPinJpeg(inputBytes) {
  const inputImage = PhotonImage.new_from_byteslice(inputBytes);
  const srcWidth = inputImage.get_width();
  const srcHeight = inputImage.get_height();

  let cropWidth = Math.round(srcHeight * (2 / 3));
  let cropHeight = srcHeight;
  if (cropWidth > srcWidth) {
    cropWidth = srcWidth;
    cropHeight = Math.round(srcWidth * (3 / 2));
  }
  const x1 = Math.max(0, Math.floor((srcWidth - cropWidth) / 2));
  const y1 = Math.max(0, Math.floor((srcHeight - cropHeight) / 2));

  const croppedImage = crop(inputImage, x1, y1, x1 + cropWidth, y1 + cropHeight);
  const resizedImage = resize(croppedImage, PIN_WIDTH, PIN_HEIGHT, SamplingFilter.Lanczos3);
  const outputBytes = resizedImage.get_bytes_jpeg(86);

  inputImage.free();
  croppedImage.free();
  resizedImage.free();

  return outputBytes;
}
