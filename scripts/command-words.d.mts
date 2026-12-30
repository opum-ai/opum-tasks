export interface CommandContract {
  readonly paths: ReadonlySet<string>;
  readonly groups: ReadonlySet<string>;
  readonly positional: ReadonlyMap<string, number>;
  readonly flags: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly literals: ReadonlyMap<string, ReadonlySet<string>>;
  readonly guides: ReadonlySet<string>;
}

export interface ContractEntry {
  readonly name: string;
  readonly parameters?: {
    readonly positional?: readonly unknown[];
    readonly flags?: Readonly<Record<string, { readonly value: string }>>;
  };
}

export function commandContract(
  entries: readonly ContractEntry[],
  usages: readonly string[],
  guides: readonly string[],
): CommandContract;

export interface ReadCommand {
  readonly path: string;
  readonly words: readonly string[];
  readonly refusal: string | null;
}

export function readCommand(
  rest: string,
  contract: CommandContract,
): ReadCommand | null;

export function readCommands(
  rest: string,
  contract: CommandContract,
): readonly (ReadCommand & { readonly name: string | null })[];
