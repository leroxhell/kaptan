export function hasSelectionInside(element: Node, selection = window.getSelection()): boolean {
  return !!selection && !selection.isCollapsed && !!selection.toString() && selection.containsNode(element, true);
}

export function preserveTextSelection(event: { detail: number; target: EventTarget | null; preventDefault(): void; stopPropagation(): void }) {
  if (event.detail > 0 && event.target instanceof Node && hasSelectionInside(event.target)) {
    event.preventDefault();
    event.stopPropagation();
  }
}
