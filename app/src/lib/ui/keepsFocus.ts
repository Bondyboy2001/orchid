// Places the user types in (the copilot, a tab's name box) mark themselves
// `data-keeps-focus`: a view opened meanwhile leaves the focus where it is.

export const focusKeptElsewhere = () => document.activeElement?.closest("[data-keeps-focus]") != null;
