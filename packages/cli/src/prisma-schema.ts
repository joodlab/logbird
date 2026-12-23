export interface SchemaField {
  name: string;
  type: string;
  list: boolean;
  /** The model a relation field points at. Relation fields hold no column of their own. */
  relation?: string;
  /** The value comes from a generator such as `cuid()`, so it says nothing about a person. */
  generated: boolean;
  /** The column is a foreign key of a relation on the same model. */
  foreignKey: boolean;
}

export interface SchemaModel {
  name: string;
  file: string;
  line: number;
  primaryKey: string[];
  fields: SchemaField[];
}

/** Removes a trailing `//` comment, leaving `//` inside a quoted string alone. */
function withoutComment(line: string): string {
  let quoted = false;
  for (let index = 0; index < line.length; index++) {
    if (line[index] === '\\') index++;
    else if (line[index] === '"') quoted = !quoted;
    else if (!quoted && line.startsWith('//', index)) return line.slice(0, index);
  }
  return line;
}

const names = (list: string | undefined): string[] => (list ?? '').split(',').flatMap((item) => /^\s*(\w+)/.exec(item)?.[1] ?? []);

/** Reads the models of a Prisma schema, which may be split over several files. Only names and types leave this function. */
export function parsePrismaSchema(files: readonly { file: string; text: string }[]): SchemaModel[] {
  const models: SchemaModel[] = [];
  for (const { file, text } of files) {
    let model: SchemaModel | undefined;
    let depth = 0;
    for (const [index, raw] of text.split(/\r?\n/).entries()) {
      const line = withoutComment(raw).trim();
      if (depth === 0) {
        const block = /^(\w+)\s+(\w+)\s*\{/.exec(line);
        if (!block) continue;
        depth = 1;
        if (block[1] === 'model') {
          model = { name: block[2] as string, file, line: index + 1, primaryKey: [], fields: [] };
          models.push(model);
        }
        if (line.endsWith('}')) {
          depth = 0;
          model = undefined;
        }
        continue;
      }
      if (line === '}') {
        depth = 0;
        model = undefined;
        continue;
      }
      if (!model) continue;
      const compound = /^@@id\(\s*(?:fields:\s*)?\[([^\]]*)\]/.exec(line);
      if (compound) model.primaryKey = names(compound[1]);
      const field = /^(\w+)\s+(\w+)(?:\([^)]*\))?(\[\])?\??(.*)$/.exec(line);
      if (!field) continue;
      const attributes = field[4] ?? '';
      if (/@id\b/.test(attributes)) model.primaryKey = [field[1] as string];
      const foreign = names(/@relation\([^)]*\bfields:\s*\[([^\]]*)\]/.exec(attributes)?.[1]);
      if (foreign.length) foreignKeys.set(model, [...(foreignKeys.get(model) ?? []), ...foreign]);
      model.fields.push({
        name: field[1] as string,
        type: field[2] as string,
        list: field[3] !== undefined,
        generated: /@default\(\s*(?:cuid|uuid|ulid|nanoid|autoincrement|auto|dbgenerated)\(/.test(attributes),
        foreignKey: false,
      });
    }
  }
  const known = new Set(models.map((model) => model.name));
  for (const model of models) {
    const foreign = new Set(foreignKeys.get(model));
    for (const field of model.fields) {
      if (known.has(field.type)) field.relation = field.type;
      field.foreignKey = foreign.has(field.name);
    }
  }
  return models;
}

const foreignKeys = new WeakMap<SchemaModel, string[]>();

/** The fields a write can store: everything but relations and columns Prisma cannot represent. */
export function scalarFields(model: SchemaModel): SchemaField[] {
  return model.fields.filter((field) => field.relation === undefined && field.type !== 'Unsupported');
}

/** The property of a Prisma client that writes a model: `RoomNight` is `client.roomNight`. */
export const delegateName = (model: string): string => model.charAt(0).toLowerCase() + model.slice(1);
