export class FreerouterError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = new.target.name;
    this.exitCode = exitCode;
  }
}

export class ConfigNotFoundError extends FreerouterError {
  constructor() {
    super("FreeRouter is not initialized. Run `freerouter init`.", 1);
  }
}

export class BadArgumentsError extends FreerouterError {
  constructor(message: string) {
    super(message, 2);
  }
}

export class MissingKeyError extends FreerouterError {
  constructor(providerId: string, envVar?: string) {
    const hint = envVar
      ? ` Set ${envVar} or run \`freerouter key set ${providerId}\`.`
      : ` Run \`freerouter key set ${providerId}\`.`;
    super(`No key found for provider "${providerId}".${hint}`, 3);
  }
}

export class ProviderUnreachableError extends FreerouterError {
  constructor(message: string) {
    super(message, 4);
  }
}

export class ProviderHttpError extends Error {
  readonly providerId: string;
  readonly status: number;

  constructor(providerId: string, status: number, message: string) {
    super(message);
    this.name = "ProviderHttpError";
    this.providerId = providerId;
    this.status = status;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
