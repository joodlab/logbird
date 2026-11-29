/** One action of a catalogue: what its events must carry. All fields are optional. */
export interface ActionDefinition {
  /**
   * Target types every event of this action carries (at least one type). With `typedAudit`, the compiler requires a
   * `targets` array whose types are declared here or in `optionalTargets`; the development check reports a declared
   * type that is missing.
   */
  targets?: readonly [string, ...string[]];
  /** Further target types an event may carry. With `targets` or `optionalTargets` set, no other type is accepted. */
  optionalTargets?: readonly string[];
  /** `true` when every event of this action records field changes (the compiler requires a `changes` array). */
  changes?: boolean;
  /** What the action means, for generated docs. Never sent. */
  description?: string;
}

/** One entry of `ActionCatalogue.list()`, for generating docs or checks. */
export interface ActionSummary {
  action: string;
  targets: readonly string[];
  optionalTargets: readonly string[];
  changes: boolean;
  description?: string;
}

/** A typed list of the actions an application records, from `defineActions`. */
export interface ActionCatalogue<D extends Record<string, ActionDefinition> = Record<string, ActionDefinition>> {
  /** A frozen copy of the definitions as given: changing the object passed in later changes nothing here. */
  readonly definitions: Readonly<D>;
  has(action: string): action is Extract<keyof D, string>;
  /** Every action, sorted by name. */
  list(): ActionSummary[];
}

function copyEntry(definition: ActionDefinition): ActionDefinition {
  const entry: ActionDefinition = {};
  if (definition.targets !== undefined) entry.targets = Object.freeze([...definition.targets]) as unknown as readonly [string, ...string[]];
  if (definition.optionalTargets !== undefined) entry.optionalTargets = Object.freeze([...definition.optionalTargets]);
  if (definition.changes !== undefined) entry.changes = definition.changes;
  if (definition.description !== undefined) entry.description = definition.description;
  return Object.freeze(entry);
}

/**
 * Declares the actions an application records, once. Pass the catalogue to `typedAudit` (from
 * `@logbird/sdk/integration`) to have TypeScript refuse an action outside it, and read `list()` to generate docs. The
 * catalogue is copied and frozen; defining one changes nothing about what is sent.
 *
 * ```ts
 * export const actions = defineActions({
 *   'booking.cancelled': { targets: ['booking'], description: 'A guest or the hotel cancelled a booking.' },
 *   'room.rate_changed': { targets: ['room'], changes: true },
 * });
 * ```
 */
export function defineActions<const D extends Record<string, ActionDefinition>>(definitions: D): ActionCatalogue<D> {
  const frozen = Object.freeze(
    Object.fromEntries(Object.keys(definitions).map((action) => [action, copyEntry(definitions[action] as ActionDefinition)])),
  ) as Readonly<D>;
  return Object.freeze({
    definitions: frozen,
    has: (action: string): action is Extract<keyof D, string> => Object.hasOwn(frozen, action),
    list: () =>
      Object.keys(frozen)
        .sort()
        .map((action) => {
          const definition = frozen[action] as ActionDefinition;
          return {
            action,
            targets: [...(definition.targets ?? [])],
            optionalTargets: [...(definition.optionalTargets ?? [])],
            changes: definition.changes === true,
            ...(definition.description === undefined ? {} : { description: definition.description }),
          };
        }),
  });
}
