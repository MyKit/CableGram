/**
 * The product was called Parley until December 2026. Everything written since says CableGram; this file is the one place that
 * still understands the old names. Stored messages cannot be rewritten: their hashes cover the metadata.
 */
const OLD = 'parley';

/** A marker the server put on a message ("cablegram.booking"), also when it was written under the old name. */
export const tag = (meta: Record<string, unknown> | null | undefined, name: string): unknown => meta?.[`cablegram.${name}`] ?? meta?.[`${OLD}.${name}`];

/** SQL: `alias` carries no marker starting with `name`. */
export const noTagSql = (alias: string, name: string) => `${alias}.metadata not like '%"cablegram.${name}%' and ${alias}.metadata not like '%"${OLD}.${name}%'`;
/** SQL: the value of a marker. */
export const tagSql = (alias: string, name: string) => `coalesce(json_extract(${alias}.metadata, '$."cablegram.${name}"'), json_extract(${alias}.metadata, '$."${OLD}.${name}"'))`;

/** AI apps cache tool names, so one connected before the rename still asks for parley_send. */
export const currentToolName = (name: unknown) => (typeof name === 'string' && name.startsWith(`${OLD}_`) ? `cablegram_${name.slice(OLD.length + 1)}` : name);

/** Header that proves a request came from our own pages. Pages opened before the rename still send the old value. */
export const fromOurPages = (value: string | undefined) => value === 'cablegram' || value === OLD;

/** The old name stays reserved, so nobody can pose as the service. */
export const OLD_HANDLES = [OLD, `${OLD}-bot`];
