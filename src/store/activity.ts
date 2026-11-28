import { create } from "zustand";

export const useActivity = create<{ pending: Record<string, string> }>(() => ({ pending: {} }));
let sequence = 0;
export function beginActivity(label: string): () => void {
  const id = String(++sequence);
  useActivity.setState((state) => ({ pending: { ...state.pending, [id]: label } }));
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    useActivity.setState((state) => {
      const pending = { ...state.pending }; delete pending[id]; return { pending };
    });
  };
}
export function hasActivity() { return Object.keys(useActivity.getState().pending).length > 0; }
