import { Context, Effect } from "effect"
import type { Action, Asset, Problem, Receipt } from "./contracts"

export type Site = Omit<Receipt, "url" | "requestId"> & { actor: string }
export function versionConflict(site: Pick<Site, "version" | "visibility" | "archived">): Problem {
  const audience = site.archived ? "archived" : site.visibility
  return {
    code: "conflict",
    message: `Current version ${site.version} is ${audience}. Inspect before editing.`,
  }
}
type Stored<A> = Effect.Effect<A, Problem>
export type Operation = { actor: string; requestId: string; digest: string }
export type Commit = Operation & {
  action: Action
  site: Site
  receipt: Receipt
  manifest?: readonly Asset[]
  prefix?: string
}
export class Registry extends Context.Service<
  Registry,
  {
    current: (actor: string, id: string) => Stored<Site | null>
    list: (actor: string, query: string, offset: number) => Stored<Site[]>
    manifest: (site: string, revision: string) => Stored<readonly Asset[] | null>
    history: (
      site: string,
      revision: string,
      offset: number,
    ) => Stored<{ revision: string; created: number }[]>
    replay: (op: Operation) => Stored<Receipt | null>
    commit: (change: Commit) => Stored<Receipt>
  }
>()("cubb/Registry") {}
export class Blobs extends Context.Service<
  Blobs,
  {
    stage: (
      prefix: string,
      items: readonly { hash: string; bytes: Uint8Array<ArrayBuffer> }[],
    ) => Stored<void>
    text: (key: string) => Stored<string>
  }
>()("cubb/Blobs") {}
