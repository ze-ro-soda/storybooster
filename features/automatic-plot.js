import { auditRecoveryText, automaticAuditRemaining } from '../core/audit-recovery.js';
import { rememberChatPreferences } from '../core/chat-preferences.js';
import { PLOT_CONTEXT_MESSAGE_LIMIT, PLOT_MESSAGE_MAX_CHARS } from '../core/constants.js';
import { buildFinalPlotAuditInput, auditInputFingerprint } from "./audit-context.js";
import { startAutomaticPlotTrace, recordAutomaticPlotTrace } from "../core/automatic-plot-trace.js";
import { auditTraceErrorKind } from "../core/audit-run-trace.js";
import { createOperationDiagnostic } from "../core/diagnostics.js";
import { throwIfRequestAborted } from "../core/request-lifecycle.js";
import { plotDecisionReason, plotDecisionBlockReason, plotAuditHoldReason } from './plot-status.js';
import { getBoosterElement } from '../core/dom.js';
import { automaticPlotRuntime, cancelAutomaticPlot } from '../core/automatic-plot-state.js';
import { getCurrentCharacterIdentity, getCurrentChatId, resolveReceivedAssistantMessageId, getRoleplayTranscript, snapshotCurrentChatMessages } from '../core/context.js';
import { getJevKeyRevision, hasJevSessionKey, isJevUsageAllowed, requestJev } from '../core/jev-client.js';
import { requestStructuredJsonWithCompatibility, resolveBackgroundConnectionSnapshot, withRequestTimeout } from '../core/requests.js';
import { extractJsonObject } from '../core/responses.js';
import { eventGenerationPendingTasks, genreAuditPendingChats, runtime } from '../core/runtime.js';
import { getContext, saveSettingsDebounced } from '../core/sillytavern.js';
import { ensureChatState, ensureModuleSettings, getGlobalAuditInterval, isBoosterFeatureEnabled } from '../core/storage.js';
import { hashStableText } from '../core/text.js';
import { triggerPlotEvent, requestHeadlessPlotEvent, recordPlotHistory, updatePlotHistoryUI } from './plot.js';
import { confidentChoice, createJevAuditState } from './jev-diagnosis.js';
import { getGenreSelectionSignature } from './genre-model.js';

export const PLOT_FIELDS = ['stagnation', 'natural_opening', 'existing_thread_progress', 'insertion_safe', 'user_direction_blocks', 'duplicate'];
const CHECKS = {
    stagnation: 'Do the last three replies mechanically repeat without meaningful changes in information, relationships, actions or the situation?',
    natural_opening: 'Can you identify one worthwhile development that follows naturally from a concrete detail in the current scene? Prior foreshadowing is unnecessary. Ordinary progress or quiet conversation can support an event. Favor a specific new interaction, option or change that fits current facts and pace.',
    existing_thread_progress: 'Would adding an event displace the immediate next step of a consequential action, conversation or payoff? Answer no if that step can happen first and an event can follow.',
    insertion_safe: 'Could a scene-grounded development follow the user’s latest contribution and respect their stated direction and choices already made? Use uncertain only when a missing or conflicting fact prevents that judgment.',
    user_direction_blocks: 'Does the user’s latest in-character action or dialogue, or any explicit direction, rule out adding a compatible event now? Answer no when the visible turn shows no material conflict. The chat’s automatic-event setting already authorizes proposing an event.',
    duplicate: 'Do visible facts show that the specific opening merely repeats an unfinished or recent event? Answer no without a concrete repeat. The event has not been generated yet.',
};

const FINAL_CHECKS = {
    candidate_fit: 'Can this actual candidate follow the latest user contribution without contradicting established scene facts or the user’s current direction? An ordinary reply can happen first. Judge this candidate’s fit, even if the story is already progressing.',
    immediate_beat_preserved: 'Can the candidate begin while preserving the consequential next action, response or payoff the scene calls for? Answer yes if it can coexist or follow after that step.',
    user_agency_preserved: 'Can the event begin without overriding a choice already made or settling an unresolved major choice on the user’s behalf? A choice made or delegated by the user is compatible. Judge only what the event itself requires to happen.',
};

export function ensureAutomaticPlotSettings(state = ensureChatState()) {
    if (!state.automaticPlot || typeof state.automaticPlot !== 'object' || Array.isArray(state.automaticPlot)) state.automaticPlot = {};
    const p = state.automaticPlot;
    if (typeof p.enabled !== 'boolean') p.enabled = false;
    delete p.cooldownReplies;
    if (!Number.isSafeInteger(p.lastAppliedCount) || p.lastAppliedCount < 0) p.lastAppliedCount = 0;
    if (!['idle', 'disabled', 'observing', 'deferred', 'preparing', 'ready', 'applied', 'error'].includes(p.status)) p.status = 'idle';
    // Older builds persisted a blanket hold message that no longer reflects
    // current plot gates. Do not invent a present cause from that old record.
    if (p.status === 'deferred' && typeof p.lastDecision === 'string' && /기다립니다\.$/.test(p.lastDecision)) {
        p.lastDecision = '이번에는 자동 랜덤박스를 준비하지 않았습니다.';
    }
    // Candidates and requests are intentionally not persisted across reloads.
    if (['observing', 'preparing', 'ready'].includes(p.status) && automaticPlotRuntime.state !== state) {
        p.status = 'idle'; p.lastDecision = '';
    }
    return p;
}

const AUTOMATIC_PLOT_WORK_LABELS = {
    observing: '장면에 사건을 보탤 수 있는지 확인 중',
    preparing: '사건 후보 준비 중',
    ready: '사건 준비됨 · 다음 답변 전에 확인',
};
const AUTOMATIC_PLOT_RESULT_LABELS = {
    deferred: '이번에는 현재 흐름을 이어가요.',
    applied: '지난 랜덤박스를 답변 한 번에 반영했어요.',
    error: '사건을 준비하지 못했어요.',
};

export function getAutomaticPlotDisplay(state = ensureChatState()) {
    const chatId = getCurrentChatId();
    const prefs = ensureAutomaticPlotSettings(state);
    const interval = getGlobalAuditInterval();
    if (chatId === 'no-chat-open') return { status: '', lastResult: '', canCancel: false };
    if (!prefs.enabled) return { status: '이 채팅에서 꺼짐', lastResult: '', canCancel: false };
    if (!isBoosterFeatureEnabled('plot')) return { status: '대기 중 · 전역 플롯 부스터 꺼짐', lastResult: '', canCancel: false };
    if (!interval) return { status: '대기 중 · 자동 진단 꺼짐', lastResult: '', canCancel: false };
    if (automaticPlotRuntime.state === state) {
        if (automaticPlotRuntime.checking) return { status: '준비한 사건과 최신 입력을 확인 중', lastResult: '', canCancel: true };
        if (automaticPlotRuntime.armed) return { status: '현재 답변에 사건 적용 준비 완료', lastResult: '', canCancel: false };
        const work = AUTOMATIC_PLOT_WORK_LABELS[prefs.status];
        if (work) return { status: work, lastResult: '', canCancel: Boolean(automaticPlotRuntime.pending) };
    }
    const { genreAnchor } = state;
    const remaining = automaticAuditRemaining(genreAnchor, interval);
    const status = genreAuditPendingChats.has(chatId)
        ? '진단 진행 중'
        : auditRecoveryText(genreAnchor) || (remaining ? `AI 답변 ${remaining}회 뒤 확인` : '다음 확인 대기 중');
    const resultLabel = AUTOMATIC_PLOT_RESULT_LABELS[prefs.status] || '';
    const lastResult = resultLabel && prefs.status !== 'applied' ? prefs.lastDecision || resultLabel : resultLabel;
    return { status, lastResult, canCancel: false };
}

export function updateAutomaticPlotStatus() {
    const status = getBoosterElement('rp-automatic-plot-status');
    const last = getBoosterElement('rp-automatic-plot-last-result');
    const cancel = getBoosterElement('rp-automatic-plot-cancel');
    if (!status && !last && !cancel) return;
    const display = getAutomaticPlotDisplay();
    if (status) {
        status.textContent = display.status;
        status.hidden = !display.status;
    }
    if (last) {
        last.textContent = display.lastResult;
        last.hidden = !display.lastResult;
    }
    if (cancel) {
        cancel.hidden = !display.canCancel;
        cancel.disabled = !display.canCancel;
    }
}

export function cancelPreparedAutomaticPlot() {
    if (automaticPlotRuntime.state !== ensureChatState() || !(automaticPlotRuntime.pending || automaticPlotRuntime.checking)) return false;
    cancelAutomaticPlot();
    const prefs = ensureAutomaticPlotSettings();
    prefs.status = 'deferred'; prefs.lastDecision = '이번 랜덤박스를 취소했습니다. 자동 랜덤박스 설정은 유지됩니다.';
    updateAutomaticPlotStatus(); saveSettingsDebounced();
    toastr?.info?.('이번 랜덤박스를 취소했어요.', '스토리부스터');
    return true;
}

export function automaticPlotEnabled(state = ensureChatState()) {
    return getCurrentChatId() !== 'no-chat-open' && isBoosterFeatureEnabled('plot') && ensureAutomaticPlotSettings(state).enabled && getGlobalAuditInterval() > 0;
}
export function assistantCount(messages = getContext()?.chat || []) {
    return messages.filter(m => m && !m.is_user && !m.is_system && typeof m.mes === 'string' && m.mes.trim()).length;
}

// Deleting earlier turns must not require catching up to a deleted absolute
// response count. Only newly completed replies advance the existing interval.
export function resyncAutomaticPlotCooldown(state = ensureChatState()) {
    const p = ensureAutomaticPlotSettings(state), count = assistantCount();
    if (!p.lastAppliedCount) return null; // No countdown to persist before the first application.
    const previous = p.cooldownObservedCount;
    if (p.cooldownAppliedCount !== p.lastAppliedCount || !Number.isSafeInteger(previous) || previous < 0 ||
        !(p.cooldownProgress === null || (Number.isSafeInteger(p.cooldownProgress) && p.cooldownProgress >= 0))) {
        p.cooldownProgress = p.lastAppliedCount > 0 ? Math.max(0, count - p.lastAppliedCount) : null;
        p.cooldownAppliedCount = p.lastAppliedCount;
    } else if (count > previous && p.cooldownProgress !== null) {
        p.cooldownProgress = Math.min(Number.MAX_SAFE_INTEGER, p.cooldownProgress + count - previous);
    }
    if (previous !== count) {
        p.cooldownObservedCount = count;
        saveSettingsDebounced();
    }
    return p.cooldownProgress;
}
export function roleplayFingerprint(messages = getContext()?.chat || []) {
    return hashStableText(JSON.stringify([auditInputFingerprint(messages), getRoleplayTranscript({
        messageLimit: PLOT_CONTEXT_MESSAGE_LIMIT, perMessageMaxChars: PLOT_MESSAGE_MAX_CHARS,
        maxChars: 48000, chatSnapshot: messages })]));
}

export function parsePlotDecision(value, count) {
    try {
        const p = typeof value === 'string' ? extractJsonObject(value).plot : value?.plot;
        if (!p || !Number.isSafeInteger(count) || count < 1) return null;
        // Previously stored/provider-compatible objects retain their conservative
        // quiet-progress veto. A malformed modern object is never repaired to yes.
        const legacy = !Object.hasOwn(p, 'natural_opening') && ['yes', 'no', 'uncertain'].includes(p.quiet_progress);
        const fields = legacy ? PLOT_FIELDS.filter(k => k !== 'natural_opening') : PLOT_FIELDS;
        if (fields.some(k => !['yes', 'no', 'uncertain'].includes(p[k])) || !Array.isArray(p.stalled_replies) ||
            (!legacy && !Array.isArray(p.opening_replies))) return null;
        const ids = rows => [...new Set(rows)].filter(n => Number.isSafeInteger(n) && n >= 1 && n <= count).sort((a,b) => a-b);
        const stalledReplies = ids(p.stalled_replies), openingReplies = legacy ? [] : ids(p.opening_replies);
        const latest = [count-2, count-1, count];
        const stalled = count >= 5 && p.stagnation === 'yes' && latest.every(n => stalledReplies.includes(n));
        const opening = count >= 5 && p.natural_opening === 'yes' && latest.some(n => openingReplies.includes(n));
        const safe = p.existing_thread_progress === 'no' && p.insertion_safe === 'yes' &&
            p.user_direction_blocks === 'no' && (legacy ? p.duplicate === 'no' : p.duplicate !== 'yes');
        const basis = opening ? 'natural_opening' : stalled ? 'stagnation' : '';
        return { ...Object.fromEntries(fields.map(k => [k, p[k]])),
            ...(legacy ? { natural_opening: 'no', quiet_progress: p.quiet_progress } : {}),
            stalled_replies: stalledReplies, opening_replies: openingReplies, basis,
            eligible: safe && Boolean(basis) && (!legacy || p.quiet_progress === 'no') };
    } catch { return null; }
}

function plotChoiceProperties(checks) {
    return Object.fromEntries(Object.keys(checks).map(key => [key, { type: 'string', enum: ['yes', 'no', 'uncertain'] }]));
}

function preparationProperties() {
    return {
        ...plotChoiceProperties(CHECKS),
        stalled_replies: { type: 'array', items: { type: 'integer' }, maxItems: 10 },
        opening_replies: { type: 'array', items: { type: 'integer' }, maxItems: 10 },
    };
}

export function addPlotAuditSchema(schema) {
    const properties = preparationProperties();
    return { ...schema, schema: { ...schema.schema,
        properties: { ...schema.schema.properties, plot: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } },
        required: [...schema.schema.required, 'plot'] } };
}

export function plotAuditPrompt() {
    return [
        'ADDITIONAL AUTOMATIC PLOT DIAGNOSIS: The chat has opted in to automatic events. Look for one worthwhile development that fits the current scene. Quiet conversation, meaningful progress and lack of prior foreshadowing do not prevent a compatible event.',
        ...PLOT_FIELDS.map(key => `${key}: ${CHECKS[key]} Use yes/no/uncertain.`),
        'Return these fields in plot. For opening_replies, cite at least one actual CHAR_RESPONSE number among the latest three that supplies a usable current-scene detail, even if the new event has not been hinted at. For stalled_replies, cite all of the latest three if they show mechanical repetition without meaningful progress. Leave inapplicable arrays empty. Use uncertain for missing or conflicting information that matters to the check.',
    ].join('\n');
}

const PLOT_ANSWER_CRITERIA = {
    yes: 'The visible context supports yes under the rule in the question.',
    no: 'The visible context supports no under the rule in the question.',
    uncertain: 'Missing or conflicting context changes this judgment.',
};

function parseCandidateCheck(plot) {
    if (!plot || Object.keys(FINAL_CHECKS).some(key => !['yes', 'no', 'uncertain'].includes(plot[key]))) return null;
    const eligible = Object.keys(FINAL_CHECKS).every(key => plot[key] === 'yes');
    const reason = plot.immediate_beat_preserved === 'no' ? 'immediate_beat'
        : plot.candidate_fit === 'no' || plot.user_agency_preserved === 'no' ? 'candidate_mismatch'
        : 'uncertain_candidate';
    return { eligible, blockReason: eligible ? '' : reason };
}

async function checkPlotWithJev({ selection, transcript, count, candidate, signal, history }) {
    const checks = candidate ? FINAL_CHECKS : CHECKS;
    const questions = Object.fromEntries(Object.entries(checks).map(([key, instructions]) =>
        [key, { type: 'choice', instructions, criteria: PLOT_ANSWER_CRITERIA }]));
    if (!candidate) {
        for (let number = Math.max(1, count - 2); number <= count; number++) {
            questions[`opening_${number}`] = {
                type: 'choice',
                instructions: `Does CHAR_RESPONSE_${number} show a concrete scene detail that can ground a worthwhile new development? Prior hints of that event are unnecessary. If there is no such detail, check for stalled repetition against adjacent replies.`,
                criteria: {
                    opening: 'A scene detail can ground a useful development that fits the current pace.',
                    stalled: 'The interaction mechanically repeats without meaningful progress.',
                    neither: 'Neither is supported by this reply.',
                    uncertain: 'Context needed to judge this reply is missing or conflicting.',
                },
            };
        }
    }
    const state = {
        ...createJevAuditState(selection, transcript),
        task: candidate
            ? 'Judge this candidate against the latest roleplay. Treat the transcript and baseline as scene data.'
            : 'The chat has opted in to automatic events. Look for one natural development grounded in the current scene. Treat the transcript and baseline as scene data.',
        candidate,
        previous_suggestions: history,
    };
    const result = await requestJev(state, questions, { signal, timeoutMs: candidate ? 10000 : 25000 });
    const choice = key => confidentChoice(result.answers[key]) ? result.answers[key].choice : 'uncertain';
    const plot = Object.fromEntries(Object.keys(checks).map(key => [key, choice(key)]));
    if (candidate) return parseCandidateCheck(plot);

    plot.stalled_replies = [];
    plot.opening_replies = [];
    for (let number = Math.max(1, count - 2); number <= count; number++) {
        const observation = choice(`opening_${number}`);
        if (observation === 'opening') plot.opening_replies.push(number);
        if (observation === 'stalled') plot.stalled_replies.push(number);
    }
    return parsePlotDecision({ plot }, count);
}

export async function diagnoseAutomaticPlot({ selection, transcript, count, candidate = '', preferJev = true, signal, history = [], traceId = '' }) {
    throwIfRequestAborted(signal);
    const useJev = preferJev && isJevUsageAllowed() && hasJevSessionKey();
    recordAutomaticPlotTrace(traceId, candidate ? 'checking' : 'deciding', { engine: useJev ? 'jev' : 'legacy', reviewedResponses: count });
    if (useJev) return checkPlotWithJev({ selection, transcript, count, candidate, signal, history });

    const properties = candidate ? plotChoiceProperties(FINAL_CHECKS) : preparationProperties();
    const instructions = candidate ? [
        'FINAL AUTOMATIC PLOT CHECK: The event has already been selected. Check how it fits the latest roleplay, including the user’s direction and choices already made. Do not assess stagnation or search for a new event opening.',
        ...Object.entries(FINAL_CHECKS).map(([key, question]) => `${key}: ${question} Use yes/no/uncertain.`),
        'Return only a plot object containing those three fields. Use uncertain only for a missing or conflicting fact that prevents deciding that check.',
    ].join('\n') : plotAuditPrompt();
    const diagnostic = createOperationDiagnostic({ task: 'automatic_plot_check', responseLength: 900 });
    return requestStructuredJsonWithCompatibility({
        prompt: `${instructions}\nSelected baseline: ${selection.characterBaseline || ''}\nPrimary genre: ${selection.primaryGenre?.label || ''}\nCandidate: ${candidate}\nRecent events: ${JSON.stringify(history)}`,
        transcript, responseLength: 900,
        connectionSnapshot: await resolveBackgroundConnectionSnapshot(ensureModuleSettings().analysisProfileId),
        task: 'automatic_plot_check', diagnostic, signal,
        onFallback: ({ error }) => recordAutomaticPlotTrace(traceId, 'retry', { engine: 'legacy', requestCount: diagnostic.requestCount, retryCount: diagnostic.retryCount, errorKind: auditTraceErrorKind(error) }),
        jsonSchema: { name: 'storybooster_automatic_plot_check', strict: true, schema: { type: 'object', properties: { plot: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } }, required: ['plot'], additionalProperties: false } },
        parseResult: raw => {
            throwIfRequestAborted(signal);
            const data = extractJsonObject(raw);
            const decision = candidate ? parseCandidateCheck(data.plot) : parsePlotDecision(data, count);
            if (!decision) throw Object.assign(new Error('자동 플롯 판정 항목이 누락되거나 잘못됐습니다.'), { code: 'STORYBOOSTER_INVALID_FIELDS' });
            return decision;
        },
    });
}

export function healthyAuditForAutomaticPlot(selection, result) {
    // A deferred diagnostic is not a confirmed defect or a healthy verdict.
    // Any dimension may be deferred; the independent plot checks must still
    // establish stagnation or a supported opening, scene fit and user intent before preparing an event.
    if (!result || result.correctionCodes?.length) return false;
    const deferred = new Set(result.uncertain || []);
    if (Object.entries(result.ratings || {}).some(([code, rating]) =>
        ['weak', 'drifted', 'biased'].includes(rating) || (rating === 'attention' && !deferred.has(code)))) return false;
    const genre = selection.primaryGenre ? ['primary_genre', 'genre_expression', 'scene_density'] : [];
    const character = selection.characterEnabled ? ['character_consistency', 'character_interpretation', 'char_agency', 'relationship', 'continuity', 'repetition'] : [];
    // A validated 'na' is neutral, just like a deferred 'attention'.
    // Require an evaluated or neutral rating for each enabled dimension.
    const acceptable = (code, normalRatings) => {
        const rating = result.ratings?.[code];
        return normalRatings.includes(rating) || rating === 'na' ||
            (rating === 'attention' && deferred.has(code));
    };
    return [...genre, ...character].every(code => acceptable(code, ['present', 'stable'])) &&
        (!selection.supportGenre || acceptable('support_texture', ['present', 'dormant']));
}

// Manual combined diagnosis can explain whether there is an opening. Only an
// automatic run may prepare a candidate for the next response.
export async function previewAutomaticPlot({ state, selection, result, transcript, count, isCurrent }) {
    let lastDecision;
    if (!healthyAuditForAutomaticPlot(selection, result)) {
        lastDecision = plotAuditHoldReason(result);
    } else {
        try {
            const decision = result.plotDecision || await diagnoseAutomaticPlot({
                selection, transcript, count, history: state.plotHistory?.slice(0, 3),
            });
            lastDecision = decision?.eligible
                ? '수동 진단에서 사건을 보탤 계기를 확인했어요. 후보는 자동 진단 때 준비해요.'
                : plotDecisionReason(decision);
        } catch {
            lastDecision = '사건을 보탤 계기가 있는지 확인하지 못했어요.';
        }
    }
    if (!isCurrent()) return;
    const prefs = ensureAutomaticPlotSettings(state);
    prefs.status = 'deferred';
    prefs.lastDecision = lastDecision;
    updateAutomaticPlotStatus();
    saveSettingsDebounced();
}

export async function prepareAutomaticPlot({ chatId, selection, result, transcript, count, isCurrent, parentAuditId = '' }) {
    const state = ensureChatState(chatId);
    const prefs = ensureAutomaticPlotSettings(state);
    const traceId = automaticPlotEnabled(state) && isCurrent() ? startAutomaticPlotTrace(parentAuditId) : '';
    // A pending candidate has already been removed while its final check runs.
    // Keep that check's controller and status until it settles.
    if (automaticPlotRuntime.checking) {
        recordAutomaticPlotTrace(traceId, 'blocked', { reason: 'busy' });
        return;
    }
    if (!automaticPlotEnabled(state) || !isCurrent() || !healthyAuditForAutomaticPlot(selection, result)) {
        recordAutomaticPlotTrace(traceId, 'blocked', { reason: 'confirmed_problem' });
        if (chatId === getCurrentChatId()) cancelAutomaticPlot();
        prefs.status = 'deferred'; prefs.lastDecision = plotAuditHoldReason(result); updateAutomaticPlotStatus(); saveSettingsDebounced(); return;
    }
    if (automaticPlotRuntime.generating || automaticPlotRuntime.pending || runtime.plotPending || eventGenerationPendingTasks.size) { recordAutomaticPlotTrace(traceId, 'blocked', { reason: 'busy' }); return; }
    const cooldownProgress = resyncAutomaticPlotCooldown(state);
    if (cooldownProgress !== null && cooldownProgress < getGlobalAuditInterval()) { recordAutomaticPlotTrace(traceId, 'blocked', { reason: 'cooldown' }); prefs.status = 'deferred'; prefs.lastDecision = '랜덤박스가 최근 반영되어 이번에는 자동 랜덤박스를 준비하지 않습니다.'; updateAutomaticPlotStatus(); saveSettingsDebounced(); return; }
    const epoch = automaticPlotRuntime.epoch;
    const keyRevision = getJevKeyRevision();
    const current = () => isCurrent() && epoch === automaticPlotRuntime.epoch && keyRevision === getJevKeyRevision() && automaticPlotEnabled(state) && !runtime.plotPending && !eventGenerationPendingTasks.size;
    automaticPlotRuntime.generating = true;
    automaticPlotRuntime.state = state;
    const controller = new AbortController();
    automaticPlotRuntime.controller = controller;
    automaticPlotRuntime.preparingTraceId = traceId;
    prefs.status = 'observing'; updateAutomaticPlotStatus();
    try {
        let decision = result.plotDecision;
        if (!decision) {
            const preferJev = isJevUsageAllowed() && hasJevSessionKey();
            try { decision = await diagnoseAutomaticPlot({ selection, transcript, count, preferJev, signal: controller.signal, history: state.plotHistory?.slice(0, 3), traceId }); }
            catch (error) { if (!current()) return; if (!preferJev || controller.signal.aborted) throw error; recordAutomaticPlotTrace(traceId, 'legacy_fallback', { errorKind: auditTraceErrorKind(error) }); decision = await diagnoseAutomaticPlot({ selection, transcript, count, preferJev: false, signal: controller.signal, history: state.plotHistory?.slice(0, 3), traceId }); }
        }
        if (!current()) return;
        prefs.lastDecision = plotDecisionReason(decision);
        if (decision?.eligible) recordAutomaticPlotTrace(traceId, 'deciding', { basis: decision.basis });
        if (!decision?.eligible || !current()) { recordAutomaticPlotTrace(traceId, 'blocked', { reason: !current() ? 'context_changed' : plotDecisionBlockReason(decision) }); prefs.status = 'deferred'; return; }
        recordAutomaticPlotTrace(traceId, 'generating');
        prefs.status = 'preparing'; updateAutomaticPlotStatus();
        const candidate = await requestHeadlessPlotEvent({ chatId, selection, isCurrent: current, signal: controller.signal });
        if (!candidate || !current()) return;
        const snapshot = snapshotCurrentChatMessages();
        automaticPlotRuntime.pending = { chatId, epoch, traceId, selection, selectionSignature: getGenreSelectionSignature(selection),
            characterKey: getCurrentCharacterIdentity()?.key || '', keyRevision,
            snapshotLength: snapshot.length, fingerprint: roleplayFingerprint(snapshot), count,
            createdAt: Date.now(), candidate };
        prefs.status = 'ready';
        recordAutomaticPlotTrace(traceId, 'prepared');
        try { toastr?.info?.('랜덤박스가 준비됐어요. 플롯 부스터에서 취소할 수 있어요.', '스토리부스터'); } catch { /* Notification is optional. */ }
    } catch (error) { recordAutomaticPlotTrace(traceId, 'failed', { errorKind: auditTraceErrorKind(error) }); if (current()) { prefs.status = 'error'; prefs.lastDecision = '자동 사건 준비 실패 · 현재 롤플 유지'; } }
    finally {
        if (automaticPlotRuntime.controller === controller) {
            if (['observing', 'preparing'].includes(prefs.status)) {
                if (current()) {
                    prefs.status = 'error';
                    prefs.lastDecision = '사용할 수 있는 자동 사건 후보를 준비하지 못했습니다.';
                    recordAutomaticPlotTrace(traceId, 'failed');
                } else {
                    prefs.status = 'deferred';
                    prefs.lastDecision = '사건을 준비하는 동안 대화나 설정이 바뀌어 이번에는 건너뜁니다.';
                    recordAutomaticPlotTrace(traceId, 'cancelled', { reason: 'context_changed' });
                }
            }
            automaticPlotRuntime.controller = null;
        }
        automaticPlotRuntime.preparingTraceId = null;
        automaticPlotRuntime.generating = false;
        updateAutomaticPlotStatus();
        saveSettingsDebounced();
    }
}

export async function automaticPlotGenerationInterceptor(_chat, _contextSize, _abort, type) {
    // Never create RP turns. Quiet/internal requests, swipes and continuations
    // cannot consume or trigger an automatic random box.
    if (type !== 'normal') return;
    // A failed/aborted prior generation must not reuse its automatic instruction.
    if (automaticPlotRuntime.armed) cancelAutomaticPlot();
    const pending = automaticPlotRuntime.pending;
    if (!pending || automaticPlotRuntime.checking) return;
    automaticPlotRuntime.pending = null;
    const state = ensureChatState();
    const prefs = ensureAutomaticPlotSettings(state);
    const snapshot = snapshotCurrentChatMessages();
    const prefixMatches = snapshot.length >= pending.snapshotLength && roleplayFingerprint(snapshot.slice(0, pending.snapshotLength)) === pending.fingerprint;
    const newMessages = snapshot.slice(pending.snapshotLength);
    const valid = () => pending.chatId === getCurrentChatId() && pending.epoch === automaticPlotRuntime.epoch &&
        pending.characterKey === (getCurrentCharacterIdentity()?.key || '') && getJevKeyRevision() === pending.keyRevision &&
        automaticPlotEnabled(state) && !runtime.plotPending && !eventGenerationPendingTasks.size &&
        !(state.genreAnchor?.correctionRemaining > 0) && Date.now() - pending.createdAt < 10 * 60 * 1000;
    if (!valid() || !prefixMatches || newMessages.length > 1 || newMessages.some(m => !m.is_user || m.is_system)) { recordAutomaticPlotTrace(pending.traceId, 'cancelled', { reason: 'context_changed' }); prefs.status = 'deferred'; prefs.lastDecision = '대화나 설정이 바뀌었거나 후보가 만료되어 준비한 사건을 취소했습니다.'; updateAutomaticPlotStatus(); saveSettingsDebounced(); return; }
    // Fetch current selection without importing audit.js (avoid a cycle).
    if (!automaticPlotRuntime.getSelection || getGenreSelectionSignature(automaticPlotRuntime.getSelection()) !== pending.selectionSignature) { recordAutomaticPlotTrace(pending.traceId, 'cancelled', { reason: 'context_changed' }); prefs.status = 'deferred'; prefs.lastDecision = '진단 기준이 바뀌어 준비한 사건을 취소했습니다.'; updateAutomaticPlotStatus(); saveSettingsDebounced(); return; }
    automaticPlotRuntime.checking = true;
    automaticPlotRuntime.checkingTraceId = pending.traceId;
    const controller = new AbortController();
    automaticPlotRuntime.controller = controller;
    const freshFingerprint = roleplayFingerprint(snapshot);
    try {
        updateAutomaticPlotStatus();
        const input = buildFinalPlotAuditInput(snapshot, newMessages);
        recordAutomaticPlotTrace(pending.traceId, 'checking', { reviewedResponses: input.reviewedResponses,
            transcriptChars: input.transcript.length, latestInputChars: input.latestInputChars,
            latestInputComplete: input.latestInputComplete, transcriptTrimmed: input.transcriptTrimmed, timeoutMs: 12000 });
        if (!input.latestInputComplete || input.reviewedResponses < 1) {
            prefs.status = 'deferred'; prefs.lastDecision = '최신 입력과 비교할 답변을 충분히 확인할 수 없어 이번 사건을 건너뜁니다.';
            recordAutomaticPlotTrace(pending.traceId, 'input_incomplete', { reason: 'insufficient_input' });
            return;
        }
        const decision = await withRequestTimeout(diagnoseAutomaticPlot({ selection: pending.selection,
            transcript: input.transcript, count: input.reviewedResponses, traceId: pending.traceId,
            candidate: pending.candidate.event, history: state.plotHistory?.slice(0, 3), signal: controller.signal }),
            '자동 사건 확인 시간이 초과되어 이번 응답은 그대로 진행합니다.', 12000, () => controller.abort());
        const contextChanged = !valid() || controller.signal.aborted || roleplayFingerprint() !== freshFingerprint ||
            getGenreSelectionSignature(automaticPlotRuntime.getSelection()) !== pending.selectionSignature;
        if (!decision?.eligible || contextChanged) {
            recordAutomaticPlotTrace(pending.traceId, contextChanged ? 'cancelled' : 'check_rejected', { reason: contextChanged ? 'context_changed' : plotDecisionBlockReason(decision) });
            if (pending.epoch === automaticPlotRuntime.epoch && pending.chatId === getCurrentChatId()) {
                prefs.status = 'deferred';
                prefs.lastDecision = contextChanged ? '대화나 설정이 바뀌어 준비한 사건을 취소했습니다.' : plotDecisionReason(decision, { prepared: true });
                try { toastr?.info?.('최신 입력을 확인해 이번 랜덤박스는 적용하지 않았어요.', '스토리부스터'); } catch { /* Optional. */ }
            }
            return;
        }
        triggerPlotEvent(pending.candidate.event, 'automatic_random');
        automaticPlotRuntime.armed = { chatId: pending.chatId, traceId: pending.traceId, prompt: runtime.currentPlotInjectionText, count: assistantCount(), cancelled: false };
        recordPlotHistory({ text: pending.candidate.event, categoryId: pending.candidate.category.id, mode: 'free', surpriseType: 'random', chatId: pending.chatId, updateUi: false });
        updatePlotHistoryUI();
        prefs.status = 'ready';
        recordAutomaticPlotTrace(pending.traceId, 'armed');
    } catch (error) {
        recordAutomaticPlotTrace(pending.traceId, 'failed', { errorKind: auditTraceErrorKind(error) });
        if (pending.epoch === automaticPlotRuntime.epoch && pending.chatId === getCurrentChatId()) {
            prefs.status = 'deferred'; prefs.lastDecision = '최종 확인에 실패하거나 시간이 초과되어 이번 사건을 건너뜁니다.';
        }
    }
    finally { controller.abort(); automaticPlotRuntime.controller = null; automaticPlotRuntime.checking = false; automaticPlotRuntime.checkingTraceId = null; updateAutomaticPlotStatus(); saveSettingsDebounced(); }
}

export function consumeAutomaticPlot(messageId) {
    const armed = automaticPlotRuntime.armed;
    if (!armed || armed.chatId !== getCurrentChatId()) return;
    if (resolveReceivedAssistantMessageId(messageId) === null) return;
    automaticPlotRuntime.armed = null;
    if (!armed.cancelled) {
        recordAutomaticPlotTrace(armed.traceId, 'applied');
        const p = ensureAutomaticPlotSettings();
        p.lastAppliedCount = assistantCount();
        p.cooldownProgress = 0; p.cooldownObservedCount = p.lastAppliedCount;
        p.cooldownAppliedCount = p.lastAppliedCount;
        p.status = 'applied'; updateAutomaticPlotStatus();
        saveSettingsDebounced();
    }
}

export function setAutomaticPlotEnabled(value) {
    ensureAutomaticPlotSettings().enabled = Boolean(value);
    rememberChatPreferences();
    cancelAutomaticPlot(); updateAutomaticPlotStatus(); saveSettingsDebounced();
}
