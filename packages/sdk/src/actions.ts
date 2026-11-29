/** One action of a catalogue: what its events must carry. All fields are optional. */
export interface ActionDefinition {
  /** Target types every event of this action carries; the typed audit requires one target of each. */
  targets?: readonly string[];
  /** Further target types an event may carry. With `targets` or `optionalTargets` set, no other type is accepted. */
  optionalTargets?: readonly string[];
  /** `true` when every event of this action records field changes. */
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
  /** The definitions as given (frozen). */
  readonly definitions: Readonly<D>;
  has(action: string): action is Extract<keyof D, string>;
  /** Every action, sorted by name. */
  list(): ActionSummary[];
}

/**
 * Declares the actions an application records, once. Pass the catalogue to `typedAudit` (or the Hono middleware's
 * `actions` option) to have TypeScript refuse a misspelt action or a missing target, and read `list()` to generate
 * docs. Defining a catalogue changes nothing about what is sent.
 *
 * ```ts
 * export const actions = defineActions({
 *   'booking.cancelled': { targets: ['booking'], description: 'A guest or the hotel cancelled a booking.' },
 *   'room.rate_changed': { targets: ['room'], changes: true },
 * });
 * ```
 */
export function defineActions<const D extends Record<string, ActionDefinition>>(definitions: D): ActionCatalogue<D> {
  const frozen = Object.freeze({ ...definitions }) as Readonly<D>;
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
