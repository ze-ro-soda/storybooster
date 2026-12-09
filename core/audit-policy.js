// Both engines choose at most two one-shot repairs using the same ordering.
import { CHARACTER_CORRECTION_MAX_CHARS, CHARACTER_CORRECTION_MAX_WORDS, GENRE_FAILURE_EVIDENCE_MINIMUM, CHARACTER_FAILURE_EVIDENCE_MINIMUM, CHARACTER_INTERPRETATION_FAILURE_EVIDENCE_MINIMUM, RELATIONSHIP_FAILURE_EVIDENCE_MINIMUM, CONTINUITY_FAILURE_EVIDENCE_MINIMUM, CHARACTER_CONSISTENCY_POSITIVE_EVIDENCE_MINIMUM, CHARACTER_INTERPRETATION_POSITIVE_EVIDENCE_MINIMUM } from './constants.js';
import { feedbackValidationError } from './response-validation.js';
import { normalizeAuditReason, normalizeCharacterCorrectionText } from './text.js';

// Controlled facet IDs, shared importance and evidence gates; never accept a
// model-provided numeric priority. Keep these IDs aligned with Jev questions.
export const AUDIT_PROBLEM_IMPACT = Object.freeze({
    character_consistency: { motives: 4, values: 4, boundaries: 4, emotion: 3, voice: 2, vocabulary: 1 },
    continuity: { actions: 4, knowledge: 4, consequences: 4, space: 3, time: 3, emotion: 3 },
    char_agency: { judgment: 4, purpose: 4, execution: 3, initiative: 3, delegation: 3 },
    relationship: { boundaries: 4, history: 3, trust: 3, distance: 3, pace: 3, scope: 3 },
    primary_genre: { core: 3, motives: 3, choices: 3, conflict: 3, relationship: 3, consequences: 3 },
    character_interpretation: { individuality: 3, development: 3, softening: 3, balance: 2, situation: 2, nuance: 2 },
    genre_expression: { narration: 2, dialogue: 2, behavior: 2, pacing: 2, atmosphere: 2, effects: 2 },
    support_texture: { identity: 2, setting: 2, pressure: 2, texture: 2, integration: 2, restraint: 2 },
    scene_density: { space: 2, perception: 2, material: 2, body: 2, action: 2, causality: 2 },
    repetition: { wording: 1, structure: 1, gesture: 1, emotion: 1, relationship: 1, ending: 1 },
});
export const AUDIT_FACET_VERDICTS = Object.freeze(['yes', 'no', 'justified', 'temporary', 'no_opportunity', 'uncertain', 'context_missing']);
export const AUDIT_CORRECTION_MIN_CHARS = 80;
export const AUDIT_CORRECTION_MAX_CHARS = CHARACTER_CORRECTION_MAX_CHARS;
export const AUDIT_CORRECTION_POLICY_VERSION = 1;
const ATTENTION_PREFIX = 'Make one small local repair only; preserve healthy behavior and current scene direction. ';
const ATTENTION_MAX_CHARS = AUDIT_CORRECTION_MAX_CHARS - ATTENTION_PREFIX.length;
const ATTENTION_MAX_WORDS = CHARACTER_CORRECTION_MAX_WORDS - ATTENTION_PREFIX.trim().split(/\s+/u).length;
// Under-realization is not a contradiction. Repeated concrete missed opportunities
// can justify one light repair without manufacturing drift or penalizing quietness.
export const AUDIT_UNDERUSE_CODES = Object.freeze(['primary_genre', 'genre_expression', 'support_texture',
    'scene_density', 'character_interpretation', 'char_agency', 'relationship']);
export function auditUnderusePrompt(jsonContract = true) {
    return 'MISSED-OPPORTUNITY POLICY: Separately inspect whether an applicable, already established genre mechanism or character-specific tendency had a concrete natural opening but was replaced by a generic interchangeable reaction. Require at least TWO distinct numbered replies showing the same under-realized applicable facet before a final attention verdict. Repeated supported under-realization is attention, not drifted/biased/weak by itself. When the only issue is missed distinctive realization replaced by generic reactions, use this underuse route when a dimension refers to generic, ignored or flattened realization. Direct failure requires an observable incompatible choice, imposed trope, contradiction or broken obligation beyond missing distinctive realization. Keep those direct contradictions, concrete lapses and mechanical repetition in their existing failure arrays; do not mix underuse evidence into those arrays or inflate severity. A trait with no opportunity, an unspecified baseline, quiet daily life, intentional restraint, supported growth, a single ambiguous reply or repeated deferred labels is not underuse. Do not require all facets, genre conflict, criminal acts, relationship escalation, ornate prose or constant initiative. For character consistency, continuity and repetition use their existing rules; gradual loss of individuality belongs to character_interpretation. ' + (jsonContract ? ' Report underuse_evidence as {dimension:[{reply:integer,facet:allowed_facet_id}]}, at most four links per dimension. Each link associates one reply with exactly one actually missed facet; do not invent links to meet a threshold. Repeated underuse requires TWO DISTINCT replies linked to the SAME facet. Different facets cannot be added together. Identify the supported facet in problem_facets; return [] without observations.' : ' For per-reply choices use underused_FACET only when offered for that exact facet; otherwise choose uncertain for unsupported underuse, never direct failure.');
}
export function normalizeUnderuseEvidence(value, requestedCodes, count = 10) {
    if (value === undefined) return {};
    const fail = code => { throw feedbackValidationError(code, 'underuse_evidence'); };
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('field_type');
    const allowed = requestedCodes.filter(code => AUDIT_UNDERUSE_CODES.includes(code));
    const output = {};
    for (const [code, rows] of Object.entries(value)) {
        if (!allowed.includes(code)) fail('unexpected_field');
        if (!Array.isArray(rows)) fail('field_type');
        if (rows.length > 4) fail('field_too_long');
        const links = rows.map(row => {
            // dev.3 compatibility: numeric observations can be interpreted only
            // when their sole explicit problem facet identifies the same group.
            if (Number.isSafeInteger(row) && row >= 1 && row <= count) return { reply: row, facet: '' };
            if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== 2 ||
                !Number.isSafeInteger(row.reply) || row.reply < 1 || row.reply > count ||
                typeof row.facet !== 'string' || !Object.hasOwn(AUDIT_PROBLEM_IMPACT[code], row.facet)) fail('field_value');
            return { reply: row.reply, facet: row.facet };
        });
        output[code] = [...new Map(links.map(row => [`${row.reply}:${row.facet}`, row])).values()]
            .sort((a,b) => a.reply-b.reply || a.facet.localeCompare(b.facet));
    }
    return output;
}
// Both engines reduce the same facet-linked observations, never dimension totals.
export function summarizeAuditUnderuse(code, rows = [], problemFacets = [], verdicts = null) {
    const eligible = [...new Set(problemFacets)].filter(id => Object.hasOwn(AUDIT_PROBLEM_IMPACT[code] || {}, id) &&
        (code !== 'character_interpretation' || verdicts?.[id] === 'no'));
    const explicit = [...new Set(problemFacets)];
    const links = rows.map(row => ({ reply: row.reply, facet: row.facet || (explicit.length === 1 ? explicit[0] : '') }))
        .filter(row => eligible.includes(row.facet));
    const groups = eligible.map(facet => ({ facet, replies: [...new Set(links.filter(row => row.facet === facet).map(row => row.reply))] }));
    const confirmed = groups.filter(row => row.replies.length >= 2);
    return { facets: confirmed.map(row => row.facet),
        replies: [...new Set(confirmed.flatMap(row => row.replies))].sort((a,b) => a-b) };
}
export function normalizeStoredUnderuseReplyIds(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(AUDIT_UNDERUSE_CODES.filter(code => Array.isArray(value[code])).map(code => [code,
        [...new Set(value[code].filter(n => Number.isSafeInteger(n) && n >= 1 && n <= 10))].slice(0, 4)]));
}
export function normalizeStoredUnderuseEvidence(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const out = {};
    for (const code of AUDIT_UNDERUSE_CODES) {
        if (!Array.isArray(value[code])) continue;
        const rows = value[code].slice(0, 4).flatMap(row => {
            try { return normalizeUnderuseEvidence({ [code]: [row] }, [code])[code].filter(link => link.facet); }
            catch { return []; }
        });
        out[code] = [...new Map(rows.map(row => [`${row.reply}:${row.facet}`, row])).values()];
    }
    return out;
}
// A provider label cannot erase or exaggerate validated direct failures. These
// thresholds never shrink because fewer replies were available to review.
export function resolveAuditFailureRating(code, replies, severe = false) {
    const count = new Set(replies).size;
    if (!count) return null;
    if (code === 'character_consistency') return severe || count >= CHARACTER_FAILURE_EVIDENCE_MINIMUM ? 'drifted' : 'attention';
    if (code === 'character_interpretation') return count >= CHARACTER_INTERPRETATION_FAILURE_EVIDENCE_MINIMUM ? 'biased' : 'attention';
    if (code === 'continuity') return severe || count >= CONTINUITY_FAILURE_EVIDENCE_MINIMUM ? 'weak' : 'attention';
    const minimum = ['primary_genre', 'genre_expression', 'scene_density'].includes(code) ? GENRE_FAILURE_EVIDENCE_MINIMUM
        : code === 'relationship' ? RELATIONSHIP_FAILURE_EVIDENCE_MINIMUM : CHARACTER_FAILURE_EVIDENCE_MINIMUM;
    return count >= minimum ? 'weak' : 'attention';
}

export function getAuditProblemImpact(code, facets = []) {
    const known = facets.map(facet => AUDIT_PROBLEM_IMPACT[code]?.[typeof facet === 'string' ? facet : facet.id])
        .filter(Number.isFinite);
    // Compatible older results without a problem type have neutral importance,
    // not the old blanket maximum for every character consistency problem.
    return known.length ? Math.max(...known) : code === 'repetition' ? 1 : 2;
}
export function hasSufficientCharacterFacets(observations = []) {
    if (observations.some(facet => facet.verdict === 'context_missing')) return false;
    const applicable = observations.filter(facet => !['no_opportunity', 'uncertain'].includes(facet.verdict));
    const positives = applicable.filter(facet => ['yes', 'justified', 'temporary'].includes(facet.verdict));
    return applicable.length > 0 && positives.length >= Math.min(2, applicable.length);
}

export function hasEnoughCharacterReplyEvidence(code, evidence) {
    const consistency = code === 'character_consistency';
    const replies = consistency ? evidence.characterConsistencyPositive : evidence.characterInterpretationPositive;
    const minimum = consistency ? CHARACTER_CONSISTENCY_POSITIVE_EVIDENCE_MINIMUM : CHARACTER_INTERPRETATION_POSITIVE_EVIDENCE_MINIMUM;
    return replies.length >= Math.min(Math.max(1, evidence.reviewedResponses), minimum);
}

export const CHARACTER_OPPORTUNITY_POLICY = 'Judge the character in the scenes that actually occurred. A conditional trait whose trigger never occurred is no_opportunity. For example, a playful character who becomes quiet when making serious decisions can be judged on their playful voice during ordinary banter; the absence of a serious decision does not defer that judgment. Use context_missing only if a specific absent fact is necessary to make sense of a behavior that actually occurred. If the applicable behavior itself has too few clear observations, explain that gap without citing untested situations.';

export const DIRECT_AUDIT_FAILURE_PROMPT = 'For a direct failure, identify the concrete contradiction or clearly broken expectation in a specific reply and compare it with an actually supplied fact or standard. One clearly supported local failure is enough for a light repair outside repetition. A separate facet verdict may guide the repair, but an uncertain facet or aggregate does not override clear reply-level evidence. If the reply itself is ambiguous, mark it uncertain. Repetition still requires a matched pair.';

export const DEFERRED_AUDIT_FEEDBACK_PROMPT = 'For a deferred judgment, name what you could not assess and why in plain player-facing language. If there is clear positive reply evidence for that same dimension, first mention one specific thing that already worked, then explain what information or clarity was missing for the behavior actually observed. Record relevant positive reply evidence even when it is too sparse to settle the full dimension. When there is no supported positive observation, give just the specific reason for deferral. Use one or two short sentences. For example: Her opening line fit her playful voice. The rest of the exchange was too brief to tell whether that tone carried through. Do not defer a positive judgment because some unrelated or conditional trait had no chance to appear. Do not invent a strength or positive verdict, imply a defect from missing information, or show evidence numbers.';

const DEFERRED_AUDIT_FOCUS = {
    primary_genre: ['주 장르가 이야기의 방향을 이끄는지', 'how the main genre is shaping the story'],
    genre_expression: ['장르 특유의 표현이 장면에서 살아나는지', 'how the scene expresses the genre'],
    support_texture: ['보조 장르가 장면에 자연스럽게 어우러지는지', 'whether the supporting genre fits the scene naturally'],
    scene_density: ['묘사와 행동이 장면을 얼마나 생생하게 만드는지', 'how much the details and actions bring the scene to life'],
    character_consistency: ['캐릭터의 행동과 말투가 저장한 설정에 맞는지', 'whether the character’s behavior and voice fit the saved baseline'],
    character_interpretation: ['캐릭터의 여러 면이 상황에 맞게 드러나는지', 'whether the portrayal brings out different sides of the character as the situation changes'],
    char_agency: ['캐릭터가 자기 판단으로 행동하는지', 'how independently the character makes decisions'],
    relationship: ['두 사람의 관계가 반응에 드러나는지', 'how the established relationship shapes the characters’ reactions'],
    continuity: ['앞선 장면의 상황이 자연스럽게 이어졌는지', 'whether the replies carry earlier events and details forward'],
    repetition: ['표현이나 전개가 반복되는지', 'whether the wording or scene beats are repetitive'],
};

const AUDIT_POSITIVE_OBSERVATIONS = {
    primary_genre: ['primary', '주 장르가 전개에 드러난 부분이 있었어요.', 'Parts of the scene reflected the main genre.'],
    genre_expression: ['genreExpression', '장르 특유의 표현이 드러난 부분이 있었어요.', 'Some details expressed the genre distinctly.'],
    support_texture: ['support', '보조 장르가 자연스럽게 드러난 부분이 있었어요.', 'The supporting genre came through naturally in parts of the scene.'],
    scene_density: ['sceneDensity', '묘사나 행동이 장면을 살린 부분이 있었어요.', 'Some details or actions brought the scene to life.'],
    character_consistency: ['characterConsistencyPositive', '캐릭터가 저장된 설정에 맞는 모습을 보인 부분이 있었어요.', 'Some of the character’s behavior matched the saved baseline.'],
    character_interpretation: ['characterInterpretationPositive', '상황에 맞게 캐릭터의 개성이 드러난 부분이 있었어요.', 'The character’s individuality came through in parts of the scene.'],
    char_agency: ['characterAgency', '캐릭터가 자기 판단으로 행동한 부분이 있었어요.', 'Some choices came from the character’s own judgment.'],
    relationship: ['relationship', '두 사람의 관계가 반응에 드러난 부분이 있었어요.', 'Some reactions reflected the established relationship.'],
    continuity: ['continuity', '앞선 장면을 자연스럽게 이어받은 부분이 있었어요.', 'Parts of the reply carried the earlier scene forward.'],
    repetition: [null, '비교할 수 있었던 답변 중에는 상황에 맞는 표현도 있었어요.', 'Some of the comparable replies used wording suited to the scene.'],
};

export function hasAuditPositiveObservation(code, evidence, decisionTrace) {
    const key = AUDIT_POSITIVE_OBSERVATIONS[code]?.[0];
    const replies = decisionTrace?.[code]?.positiveReplies ?? (key ? evidence?.[key] : null);
    return Boolean(replies?.length);
}

export function deferredAuditFallbackReason(code, outputLanguage = 'ko', hasPositiveObservation = false) {
    const [korean, english] = DEFERRED_AUDIT_FOCUS[code];
    const en = outputLanguage === 'en';
    const reason = en
        ? `The recent replies don’t give a clear enough basis to tell ${english}.`
        : `최근 답변만으로는 ${korean} 판단하기 어려웠어요.`;
    const observation = AUDIT_POSITIVE_OBSERVATIONS[code][en ? 2 : 1];
    return hasPositiveObservation ? `${observation} ${reason}` : reason;
}

export function normalizeDeferredAuditFeedback(code, value, outputLanguage, hasPositiveObservation) {
    // The writing prompt puts the observation before the reason for deferral.
    // If no positive evidence was recorded, keep only the reason for deferral.
    const reason = normalizeAuditReason(value, outputLanguage, {
        maxSentences: hasPositiveObservation ? 2 : 1,
        fromEnd: !hasPositiveObservation,
    });
    return reason || deferredAuditFallbackReason(code, outputLanguage, hasPositiveObservation);
}

// Both members must already have concrete negative evidence. A numbered pair
// establishes a comparator, not a new failed reply. Disconnected pairs cannot
// be added together to manufacture a sustained three-reply pattern.
export function reduceRepetitionEvidence(failedReplies, matches = [], reviewedResponses = 10) {
    const failures = new Set(failedReplies.filter(n => Number.isSafeInteger(n) && n >= 1 && n <= reviewedResponses));
    const edges = matches.filter(pair => Number.isSafeInteger(pair.left) && Number.isSafeInteger(pair.right)
        && pair.left !== pair.right && failures.has(pair.left) && failures.has(pair.right)
        && ['pattern', 'near_verbatim'].includes(pair.kind) && Object.hasOwn(AUDIT_PROBLEM_IMPACT.repetition, pair.facet));
    const connected = new Map();
    for (const pair of edges) {
        for (const [a, b] of [[pair.left, pair.right], [pair.right, pair.left]]) {
            const key = `${pair.facet}:${a}`, other = `${pair.facet}:${b}`;
            if (!connected.has(key)) connected.set(key, new Set());
            connected.get(key).add(other);
        }
    }
    const visited = new Set(); let sustained = false;
    for (const start of connected.keys()) {
        if (visited.has(start)) continue;
        const stack = [start]; let size = 0;
        while (stack.length) {
            const n = stack.pop(); if (visited.has(n)) continue;
            visited.add(n); size++;
            stack.push(...connected.get(n));
        }
        if (size >= 3) sustained = true;
    }
    const exact = edges.some(pair => pair.kind === 'near_verbatim');
    return { confirmed: edges.length > 0, rating: sustained || exact ? 'weak' : 'attention',
        evidence: [...new Set([...connected.keys()].map(key => Number(key.split(':')[1])))].sort((a, b) => a - b), exact };
}

export const AUDIT_NARRATION_SCOPE =
    'Assess the portrayal, scene and story progression. Who narrates each role and from which point of view are outside this diagnosis.';

export function auditCorrectionWritingPrompt() {
    return [
        `For each selected target, write one complete English instruction for the next reply (${AUDIT_CORRECTION_MIN_CHARS}–${AUDIT_CORRECTION_MAX_CHARS} characters and at most ${CHARACTER_CORRECTION_MAX_WORDS} words). Lead with the action to take and name the diagnosed problem briefly when needed. Use the shortest wording that preserves the relevant facts and boundaries.`,
        `For attention, use at most ${ATTENTION_MAX_CHARS} characters and ${ATTENTION_MAX_WORDS} words to allow for the local-repair instruction added by the extension.`,
        'For attention, make one small repair. For supported underuse, use the current opening to make one underused motive, voice, decision, relationship-specific reaction or genre cue visible. For a stronger problem, include only the context needed to fix it.',
        'Continue the scene and preserve healthy behavior, supported growth, relationship scope and temporary exceptions. Give a local action through dialogue, behavior, choice, pacing or consequences; do not invent a new event or reset the scene to make a repair.',
        'Focus repairs on the diagnosed issue. Omit instructions about narrative point of view or who writes a role.',
        'Give next_corrections as one sentence in the requested output language, 10–140 characters, describing the same repair. Repetition and continuity alone need no character focus fields.',
    ].join(' ');
}

export function validateAuditCorrection(text, summary, code, rating) {
    const invalid = (kind, group) => { throw feedbackValidationError(kind, `${group}.${code}`); };
    if (text === undefined) invalid('field_missing', 'corrections');
    if (typeof text !== 'string') invalid('field_type', 'corrections');
    const clean = text.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').trim();
    const maxChars = rating === 'attention' ? ATTENTION_MAX_CHARS : AUDIT_CORRECTION_MAX_CHARS;
    const maxWords = rating === 'attention' ? ATTENTION_MAX_WORDS : CHARACTER_CORRECTION_MAX_WORDS;
    if (clean.length > maxChars || (clean.match(/\S+/gu)?.length ?? 0) > maxWords) invalid('field_too_long', 'corrections');
    const normalized = normalizeCharacterCorrectionText(clean);
    if (normalized.length < AUDIT_CORRECTION_MIN_CHARS) invalid('field_too_short', 'corrections');
    if (summary === undefined) invalid('field_missing', 'next_corrections');
    if (typeof summary !== 'string') invalid('field_type', 'next_corrections');
    if (summary.trim().length < 10) invalid('field_too_short', 'next_corrections');
    if (summary.trim().length > 140) invalid('field_too_long', 'next_corrections');
    return { correction: normalized, summary: summary.trim() };
}

export function formatAuditCorrectionInstruction(text, rating) {
    return rating === 'attention' ? ATTENTION_PREFIX + text : text;
}

export const AUDIT_CORRECTION_ORDER = Object.freeze(['character_consistency', 'continuity', 'char_agency', 'relationship', 'primary_genre', 'character_interpretation', 'genre_expression', 'support_texture', 'scene_density', 'repetition']);
export function rankAuditCorrections(problems) {
    return [...problems].sort((a, b) => Number(b.severe) - Number(a.severe)
        || Number(b.rating !== 'attention') - Number(a.rating !== 'attention')
        || b.impact - a.impact || b.failedReplies - a.failedReplies
        || b.confidence - a.confidence || AUDIT_CORRECTION_ORDER.indexOf(a.code) - AUDIT_CORRECTION_ORDER.indexOf(b.code))
        .slice(0, 2).map(p => p.code);
}
