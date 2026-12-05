// One of a few choices that app.css follows by an attribute on the root. The first needs none, so that
// it is what is painted first. `choice` is reactive, for what cannot be styled with CSS.

export class RootChoice<T extends string> {
  choice: T = $state()!;
  readonly #all: readonly T[];
  readonly #name: string;

  /** `name` is the attribute's, as in `dataset`. */
  constructor(name: string, all: readonly T[]) {
    this.#name = name;
    this.#all = all;
    this.choice = all[0];
  }

  apply(choice: T, root: HTMLElement = document.documentElement): void {
    if (choice === this.#all[0]) delete root.dataset[this.#name];
    else root.dataset[this.#name] = choice;
    this.choice = choice;
  }

  /** Keeps it, so that the window opens in it before the settings have been read. */
  remember(choice: T): void {
    try {
      localStorage.setItem(`command-center.${this.#name}`, choice);
    } catch {
      // Without storage the window opens in the first.
    }
  }

  restore(root?: HTMLElement): void {
    try {
      const last = localStorage.getItem(`command-center.${this.#name}`);
      const choice = this.#all.find((c) => c === last);
      if (choice) this.apply(choice, root);
    } catch {
      // As above.
    }
  }
}
