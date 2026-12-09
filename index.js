// StoryBooster entry point: bind UI callbacks, then initialize exactly once.
import { registerUiHooks } from './core/ui-hooks.js';
import { initializeStoryBooster } from './app/bootstrap.js';
import { safelyUpdateCharacterBoosterPanel, safelyUpdateGenreAnchorPanel, updateCharacterBaselineActionStates, updateGenreAnchorPanel } from './ui/panels.js';
import { populateGenreSelectionControls } from './ui/genre-controls.js';
import { automaticPlotGenerationInterceptor, updateAutomaticPlotStatus } from './features/automatic-plot.js';
import { prepareStoryBoosterGeneration } from './features/audit.js';

globalThis.storyboosterAutomaticPlotInterceptor = (chat, contextSize, abort, type) => {
    prepareStoryBoosterGeneration(type);
    return automaticPlotGenerationInterceptor(chat, contextSize, abort, type);
};

registerUiHooks({ populateGenreSelectionControls, safelyUpdateCharacterBoosterPanel, safelyUpdateGenreAnchorPanel, updateCharacterBaselineActionStates, updateGenreAnchorPanel, updateAutomaticPlotStatus });
initializeStoryBooster();
