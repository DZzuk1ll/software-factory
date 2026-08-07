import { z } from "zod";
import type { PiRpcProcess } from "./rpc-process.js";

const ProfileCommandSchema = z.string().regex(/^\/[a-z0-9:_-]+$/u).nullable();

export class PiProductSession {
  readonly #rpc: PiRpcProcess;
  readonly #profileCommand: string | null;
  #firstPrompt = true;

  constructor(rpc: PiRpcProcess, profileCommand: string | null) {
    this.#rpc = rpc;
    this.#profileCommand = ProfileCommandSchema.parse(profileCommand);
  }

  public async run(prompt: string): Promise<void> {
    const message =
      this.#firstPrompt && this.#profileCommand !== null ? `${this.#profileCommand}\n\n${prompt}` : prompt;
    await this.#rpc.prompt(message);
    this.#firstPrompt = false;
    await this.#rpc.waitForSettled(300_000);
  }

  public async continue(message: string): Promise<void> {
    await this.#rpc.steer(message);
  }

  public async pause(): Promise<void> {
    await this.#rpc.abort();
  }

  public async messages(): Promise<readonly unknown[]> {
    return await this.#rpc.getMessages();
  }
}
