// The example project offered on an empty account.
import type { Store } from "../store.ts";
import type { Model } from "../model.ts";
import { addDays } from "../dates.ts";
import { addFolder, addProject, addTag, addTask } from "../ops.ts";

export function seedExample(store: Store, model: () => Model, today: string) {
  const home = addFolder(store, model(), "Home");
  const phone = addTag(store, model(), "phone");
  const errands = addTag(store, model(), "errands");
  const computer = addTag(store, model(), "computer");
  const waiting = addTag(store, model(), "waiting");
  const kitchen = addProject(store, model(), { name: "Kitchen renovation", folderId: home, lastReviewed: addDays(today, -2) });

  const add = (title: string, fields: Record<string, unknown> = {}) => addTask(store, model(), { title, projectId: kitchen, ...fields });
  add("Email the contractor the floor plan", { tagIds: [computer], due: addDays(today, -1) });
  add("Call Dana about the cabinet quote", { tagIds: [phone], due: `${today}T17:00`, flagged: true,
    note: "Ask about lead time on the shaker doors and whether the quote includes install." });
  add("Pick up tile samples", { tagIds: [errands], defer: addDays(today, 5) });
  add("Measure the window wall", { tagIds: [] });
  const appliances = add("Appliances", { kind: "sequential" });
  addTask(store, model(), { title: "Compare dishwasher models", parentId: appliances, tagIds: [computer], due: addDays(today, 3), flagged: true });
  addTask(store, model(), { title: "Order the dishwasher", parentId: appliances, tagIds: [computer], due: addDays(today, 11) });
  add("Building permit from the city", { tagIds: [waiting], defer: addDays(today, 2), due: addDays(today, 9) });

  addTask(store, model(), { title: "Look into a standing desk", tagIds: [computer] });
  addTask(store, model(), { title: "Renew passport before March", due: addDays(today, 20) });
}
