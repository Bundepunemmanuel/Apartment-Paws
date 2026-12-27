// Stock Photo Selector — Agent 5 of 7 (Apartment Paws — 100% Stock-Only)
// Strictly NEVER calls env.AI.run() / FLUX.2. Zero AI artifacts, zero Neurons.
// Uses shared per-run caching & circuit breakers so rate limits never spam
// providers or dump temporary 429 failures into the Review Queue.

import {
  STATUS,
  DAILY_POSTING_CAP,
  CATEGORY_SPECIES,
  CATEGORY_STOCK_FALLBACKS,
  CATEGORY_REQUIRED_PHOTO_TERMS,
  CATEGORY_AVOID_PHOTO_TERMS,
  PIN_WIDTH,
  PIN_HEIGHT,
} from '../config.js';
import { askGeminiForJSON } from '../lib/gemini.js';
import { logRun } from '../lib/log.js';
import { saveImage, uint8ArrayToBase64 } from '../lib/storage.js';
import {
  createStockProviderState,
  searchStockPhotos,
  downloadAndFormatStockPin,
} from '../lib/stockPhotos.js';
import { enqueueForReview, recordTopicError } from '../lib/usage.js';

const SPECIES_WORD_RE = {
  dog: /\b(dog|dogs|puppy|golden retriever|corgi|terrier|labrador|bulldog|poodle)\b/i,
  cat: /\b(cat|cats|kitten|tabby|kitty|calico|siamese)\b/i,
  pet: /\b(dog|dogs|puppy|cat|cats|kitten|tabby|pet)\b/i,
};
const UNSEARCHABLE_PROP_RE = /\b(broom|vacuum|lint|roller|brush|spray|enzyme|purifier|hepa|ramp|bin|tray|snuffle|lick|mat|guard|enclosure|scraper|deodorizer|wipes|towel)\b/gi;
const MAX_QUERIES_PER_TOPIC = 2;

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
    return [{ info: `Daily stock photo target reached (${usedToday}/${DAILY_POSTING_CAP}). Nothing queued this wave.` }];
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
    return [{ info: `Nothing waiting for a stock photo this wave. Daily progress: ${usedToday}/${DAILY_POSTING_CAP}.` }];
  }

  const providerState = createStockProviderState();
  const summary = [];

  for (const topic of pending) {
    try {
      const result = await selectStockPhotoForTopic(env, topic, providerState);
      if (result.rateLimited) {
        summary.push({
          id: topic.id,
          title: topic.title,
          skipped: 'stock_api_rate_limited_will_retry_next_wave',
          providers: result.providers,
          errors: result.errors,
        });
        await logRun(env, 'image_generator', topic.id, 'warn', `rate-limited (${result.errors.join('; ')}) — kept in written queue`);
      } else if (result.noStockMatch) {
        summary.push({
          id: topic.id,
          title: topic.title,
          skipped: 'no_stock_photo_found_flagged_for_review',
          providers: result.providers,
          errors: result.errors,
        });
        await logRun(env, 'image_generator', topic.id, 'ok', 'stock-only: no unused matching photo — queued for manual check');
      } else {
        summary.push({
          id: topic.id,
          title: topic.title,
          model: result.model,
          credit: result.credit,
          query: result.searchQuery,
          dimensions: `${PIN_WIDTH}x${PIN_HEIGHT}`,
          size_kb: result.sizeKb,
          storage: result.storage,
          image: [{ title: 'View fetched photo', url: `/image/${topic.id}`, snippet: result.credit }],
        });
        await logRun(env, 'image_generator', topic.id, 'ok', `${result.model} (${result.credit}), ${result.sizeKb}KB`);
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
  const fallbacks = CATEGORY_STOCK_FALLBACKS[topic.category_slug] || ['dog sleeping home', 'cat window home'];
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

async function selectStockPhotoForTopic(env, topic, providerState) {
  const usedUrls = await getUsedStockUrls(env);
  const species = CATEGORY_SPECIES[topic.category_slug] || 'pet';
  const attemptIdx = Number(topic.image_attempts || 0);
  const fallbackList = CATEGORY_STOCK_FALLBACKS[topic.category_slug] || ['dog sleeping home', 'cat window home'];
  const rotatedFallback = fallbackList[attemptIdx % fallbackList.length];

  // Pick a broad proven query on retries so we immediately get a rich unused pool
  const primaryQuery = attemptIdx > 0 ? rotatedFallback : await buildStockQuery(env, topic, species);
  const queriesToTry = [primaryQuery, rotatedFallback]
    .filter((q, idx, arr) => q && arr.indexOf(q) === idx)
    .slice(0, MAX_QUERIES_PER_TOPIC);

  let pool = [];
  let activeQuery = primaryQuery;
  let providers = [];
  let sawRateLimit = false;
  const errors = [];

  for (let i = 0; i < queriesToTry.length; i++) {
    const q = queriesToTry[i];
    if (i > 0) await sleep(1200);

    const res = await searchStockPhotos(env, q, {
      perPage: 40,
      excludedUrls: usedUrls,
      species,
      preferredTerms: CATEGORY_REQUIRED_PHOTO_TERMS[topic.category_slug] || [],
      avoidTerms: CATEGORY_AVOID_PHOTO_TERMS[topic.category_slug] || [],
      state: providerState,
    });
    providers = Array.from(new Set([...providers, ...res.providers]));
    errors.push(...res.errors);
    if (res.rateLimited) sawRateLimit = true;

    if (res.candidates.length) {
      pool = res.candidates;
      activeQuery = q;
      break;
    }

    // Stop immediately if providers are already rate-limiting us
    if (res.rateLimited) break;
  }

  if (!pool.length) {
    if (sawRateLimit) {
      await env.DB
        .prepare(`UPDATE topics SET last_error = ?, updated_at = datetime('now') WHERE id = ?`)
        .bind(
          `Temporary stock API rate limit (${errors.join('; ') || '429'}) — kept in written queue for next wave`,
          topic.id
        )
        .run();
      return { rateLimited: true, providers, errors };
    }

    await env.DB
      .prepare(`UPDATE topics SET status = ?, last_error = ?, updated_at = datetime('now') WHERE id = ?`)
      .bind(
        STATUS.NEEDS_MANUAL_CHECK,
        `No unused ${species} stock photo matched (${queriesToTry.join(', ')}) [${errors.join('; ') || '0 results'}]`,
        topic.id
      )
      .run();
    await enqueueForReview(env, topic.id);
    return { noStockMatch: true, providers, errors };
  }

  // Offset by image_attempts so QA retries always pick a fresh unused photo
  const offset = attemptIdx % pool.length;
  const ordered = pool.slice(offset).concat(pool.slice(0, offset));

  let chosen = null;
  let outputBytes = null;
  const downloadErrors = [];

  for (const candidate of ordered.slice(0, 5)) {
    try {
      outputBytes = await downloadAndFormatStockPin(candidate);
      chosen = candidate;
      break;
    } catch (err) {
      downloadErrors.push(`${candidate.provider}#${candidate.id}: ${err.message}`);
    }
  }

  if (!chosen || !outputBytes) {
    throw new Error(`All stock photo downloads failed: ${downloadErrors.join('; ')}`);
  }

  const outputBase64 = uint8ArrayToBase64(outputBytes);
  const sizeKb = Math.round(outputBytes.length / 1024);
  const saved = await saveImage(env, topic.id, 'hero', outputBase64);
  const modelTag = `stock:${chosen.provider}`;
  const stockUrl = chosen.pageUrl || chosen.downloadUrl;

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
    .bind(`stock query: ${activeQuery}`, modelTag, stockUrl, chosen.credit, topic.id)
    .run();

  await env.DB
    .prepare(`UPDATE topics SET status = ?, last_error = NULL, updated_at = datetime('now') WHERE id = ?`)
    .bind(STATUS.QA_PENDING, topic.id)
    .run();

  return {
    searchQuery: activeQuery,
    credit: chosen.credit,
    sizeKb,
    model: modelTag,
    storage: saved.storage,
  };
}
