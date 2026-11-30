import { CHARACTER_BOOST_CORRECTION_CODES, GENRE_CORRECTION_MODULES } from "../core/constants.js";
import { getGenrePromptLabel } from "../core/storage.js";
import { getGenreProfile } from "./genre-model.js";

const USER_AGENCY =
    "Leave {{user}}'s new actions, dialogue, thoughts, feelings, bodily reactions, choices and consent to {{user}}.";
const ROLEPLAY_OUTPUT =
    "Write only the roleplay in the established point of view, language and format. Keep these instructions private.";

function section(title, ...lines) {
    return [title, ...lines.filter(Boolean)].join("\n");
}

function buildGenreSection(primary, support) {
    const main = getGenreProfile(primary);
    const secondary = support && getGenreProfile(support);
    return section(
        "## Genre — how the scene plays",
        "Use the primary genre cues that fit this beat. Allow quiet progress without forcing an event.",
        `Primary — ${getGenrePromptLabel(primary)}: ${main.identity}`,
        `- Ways it can show: ${main.signals}`,
        `- What it changes: ${main.effects}`,
        `- Boundary: ${main.guard}`,
        secondary && "Use the supporting genre only as secondary pressure or texture when there's an opening. Otherwise leave it dormant.",
        secondary && `Supporting — ${getGenrePromptLabel(support)}: ${secondary.identity}`,
        secondary && `- Texture: ${secondary.texture}`,
        secondary && `- Boundary: ${secondary.guard}`,
    );
}

function buildCharacterSection(anchor) {
    return section(
        "## Character — how {{char}} responds",
        "- Let {{char}} make their own choices from established motives, values and limits, in their own voice. Show justified growth and situational restraint.",
        "- Use the specific shared history, trust, tension and boundaries of this relationship. Carry forward the last action and emotional beat; avoid echoing or mechanically repeating recent expression.",
        anchor && "Use the character reminder where it fits. The full card and established play govern continuity and identity.",
        anchor && `<character_boost_anchor>\n${anchor}\n</character_boost_anchor>`,
    );
}

function buildCorrectionSection(codes, byCode, legacyText, baseline) {
    if (!codes.length) {
        return section(
            "## Final check",
            "If the draft drifts from the scene or the active guidance, fix only the largest drift silently.",
        );
    }

    const useLegacy = Boolean(legacyText && codes.some(
        code => CHARACTER_BOOST_CORRECTION_CODES.has(code) && !byCode[code],
    ));
    const repairs = codes
        .filter(code => byCode[code] || !useLegacy || !CHARACTER_BOOST_CORRECTION_CODES.has(code))
        .map(code => `- ${byCode[code] || GENRE_CORRECTION_MODULES[code]}`);

    return section(
        "## Diagnosed repairs — next reply only",
        "Show each listed repair in the current beat. If a one-shot task is active, work the repairs into how you carry out that task, without adding an unrelated beat.",
        ...repairs,
        useLegacy && `- ${legacyText}`,
        baseline && !useLegacy && "Use this reference only for the listed repairs:",
        baseline && !useLegacy && `<character_baseline_reference>\n${baseline}\n</character_baseline_reference>`,
    );
}

export function buildGenrePromptText({
    primaryGenre, supportGenre, characterBoostActive, characterBoostAnchor,
    correctionCodes = [], correctionByCode = {}, correctionText, correctionCharacterBaseline,
}) {
    if (!primaryGenre && !characterBoostActive && !correctionCodes.length) return "";

    return [
        section(
            "# StoryBooster — ongoing roleplay guidance",
            "Use this guidance for in-character continuation. For explicit OOC requests, follow the user's requested task and format.",
            "Carry forward established facts. A one-shot block sets this reply's task and its exceptions.",
            USER_AGENCY,
        ),
        primaryGenre && buildGenreSection(primaryGenre, supportGenre),
        characterBoostActive && buildCharacterSection(characterBoostAnchor),
        buildCorrectionSection(correctionCodes, correctionByCode, correctionText, correctionCharacterBaseline),
    ].filter(Boolean).join("\n\n");
}

export function buildPlotInjectionPrompt(event, { chaos = false } = {}) {
    return section(
        "# StoryBooster — next reply: plot event",
        "Continue the latest scene and make the event below visibly start in this reply. A hint or promise is not a start.",
        chaos
            ? "Chaos exception: show the occurrence as given, without rationalizing, softening or replacing it for genre, plausibility or continuity. Keep the current scene as the entry point and preserve established facts the event does not displace."
            : "Respond to {{user}}'s latest contribution as the event begins. Keep its central change; adapt only surface details for established facts and spatial continuity.",
        "Let {{char}} react and act in their established voice, within their motives, abilities and relationship boundaries.",
        USER_AGENCY,
        ROLEPLAY_OUTPUT,
        `<plot_event>\n${event}\n</plot_event>`,
    );
}

export function buildCharacterQuestionInstruction() {
    return section(
        "# StoryBooster — next reply: one in-character question",
        "Have {{char}} ask {{user}} one new question. Choose a new subject, unknown detail or purpose. Do not rephrase earlier questions or ask for facts already given.",
        "Choose any subject without favoring relationship or emotional themes. The scene, genre, profile and relationship may shape delivery; they do not restrict the topic. Keep {{char}}'s voice and in-world knowledge.",
        "Keep the current time, place, positions and situation. Use at most one brief action or one or two short sentences to lead into the question. Introduce no other event or resolution.",
        "Make the question {{char}}'s final spoken line and stop there.",
        USER_AGENCY,
        ROLEPLAY_OUTPUT,
    );
}
