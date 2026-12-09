// Types for the first-publication stub packer (OTSK-605).

export interface Stub {
  readonly directory: string;
  readonly path: string;
  readonly name: string;
  readonly version: string;
  readonly notice: string;
  readonly expectedFiles: readonly string[];
}

export interface PackedStub {
  readonly tarball: string;
  readonly integrity: string;
  readonly files: readonly string[];
}

export const LAUNCHER: string;
export const LAUNCHER_DIRECTORY: string;
export const RESERVED_VERSION: string;
export const LAUNCHER_NOTICE: string;
export const PLATFORM_NOTICE: string;
export const STUB_DIRECTORIES: readonly string[];

export function publishArgs(tarball: string): string[];
export function deprecateArgs(name: string, notice: string): string[];
export function readStub(
  directory: string,
  options?: { readonly stubRoot?: string },
): Promise<Stub>;
export function pack(stub: Stub, destination: string): Promise<PackedStub>;
export function assertFileList(
  stub: Stub,
  files: readonly string[],
): void;
