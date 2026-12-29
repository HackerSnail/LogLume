import { StateEffect } from "@codemirror/state";
import { invertedEffects } from "@codemirror/commands";

/** Only the exact history event for a file in a batch may be replayed.
 * A non-history text edit remaps the event, so drop its permission. */
export const replaceMark = StateEffect.define<symbol>({
  map: (mark, mapping) => mapping.empty ? mark : undefined,
});

export const replaceHistory = invertedEffects.of(tr => {
  const mark = tr.effects.find(e => e.is(replaceMark));
  return mark ? [mark] : [];
});
