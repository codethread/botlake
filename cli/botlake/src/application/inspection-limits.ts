export const inspectionSampleLimit = 64;

export const inspectPath = (path: string): string => truncate(path, 1024);
export const inspectIdentity = (identity: string): string => truncate(identity, 128);

function truncate(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}
