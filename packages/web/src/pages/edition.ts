/** Show only the schedule fields that apply to the chosen schedule. */
export function editionPage(): void {
  const kind = document.querySelector<HTMLSelectElement>("#schedule-kind");
  if (!kind) return;
  const sync = () => {
    for (const el of document.querySelectorAll<HTMLElement>("[data-schedule]"))
      el.hidden = !(el.dataset.schedule ?? "").split(" ").includes(kind.value);
  };
  kind.addEventListener("change", sync);
  sync();
}
