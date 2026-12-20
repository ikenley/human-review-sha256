import { GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

const conditionalCheckFailed = () => {
  const err = new Error("The conditional request failed");
  err.name = "ConditionalCheckFailedException";
  return err;
};

/**
 * In-memory stand-in for DynamoDBDocumentClient. Supports exactly the
 * expressions ReviewRepository writes, and throws on anything else so a new
 * query shape can't silently pass.
 */
export class FakeDynamoDb {
  public items = new Map<string, Record<string, any>>();
  /** Runs before each UpdateCommand is applied, to simulate a concurrent
   *  writer winning a race. Cleared by reset(). */
  public beforeUpdate: ((pk: string) => void) | null = null;

  public reset() {
    this.items.clear();
    this.beforeUpdate = null;
  }

  public async send(command: unknown) {
    if (command instanceof PutCommand) {
      const { Item, ConditionExpression } = command.input;
      const item = structuredClone(Item) as Record<string, any>;
      // Mirror removeUndefinedValues: undefined attributes aren't stored.
      for (const key of Object.keys(item)) {
        if (item[key] === undefined) delete item[key];
      }
      if (ConditionExpression === "attribute_not_exists(pk)") {
        if (this.items.has(item.pk)) throw conditionalCheckFailed();
      } else if (ConditionExpression) {
        throw new Error(
          `FakeDynamoDb: unsupported condition ${ConditionExpression}`,
        );
      }
      this.items.set(item.pk, item);
      return {};
    }

    if (command instanceof GetCommand) {
      const item = this.items.get(command.input.Key?.pk);
      return { Item: item ? structuredClone(item) : undefined };
    }

    if (command instanceof UpdateCommand) {
      const {
        Key,
        UpdateExpression = "",
        ConditionExpression,
        ExpressionAttributeNames = {},
        ExpressionAttributeValues = {},
      } = command.input;
      this.beforeUpdate?.(Key?.pk);
      const item = this.items.get(Key?.pk);

      if (ConditionExpression === "#status = :from") {
        if (
          !item ||
          item[ExpressionAttributeNames["#status"]] !==
            ExpressionAttributeValues[":from"]
        ) {
          throw conditionalCheckFailed();
        }
      } else if (ConditionExpression) {
        throw new Error(
          `FakeDynamoDb: unsupported condition ${ConditionExpression}`,
        );
      }
      if (!item) throw new Error("FakeDynamoDb: update of missing item");

      const match = UpdateExpression.match(/^SET (.+)$/);
      if (!match)
        throw new Error(`FakeDynamoDb: unsupported update ${UpdateExpression}`);
      for (const assignment of match[1].split(",")) {
        const [name, value] = assignment.trim().split(/\s*=\s*/);
        item[ExpressionAttributeNames[name]] = structuredClone(
          ExpressionAttributeValues[value],
        );
      }
      return command.input.ReturnValues === "ALL_NEW"
        ? { Attributes: structuredClone(item) }
        : {};
    }

    throw new Error(
      `FakeDynamoDb: unsupported command ${(command as any)?.constructor?.name}`,
    );
  }
}

/** Records every command (its class name and input). `failWith` makes sends
 *  throw; `respondWith` replaces the default empty response. */
export class RecordingClient {
  public sent: any[] = [];
  public commands: string[] = [];
  public failWith: Error | null = null;
  public respondWith: Record<string, unknown> = {};

  public reset() {
    this.sent = [];
    this.commands = [];
    this.failWith = null;
    this.respondWith = {};
  }

  public async send(command: { input: unknown }) {
    if (this.failWith) throw this.failWith;
    this.sent.push(command.input);
    this.commands.push(command.constructor.name);
    return this.respondWith;
  }
}

export const namedError = (name: string, message = name) => {
  const err = new Error(message);
  err.name = name;
  return err;
};
