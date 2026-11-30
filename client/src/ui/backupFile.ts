import type { Store } from "../store.ts";
import { exportData } from "../backup.ts";

export function downloadBackup(store: Store, today: string) {
  const blob = new Blob([exportData(store)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `horizon-backup-${today}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}
