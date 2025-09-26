import { Mastra } from '@mastra/core/mastra';
import { createLogger } from '@mastra/core/logger';
import { openai } from '@ai-sdk/openai';
import { Agent } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { Stagehand } from '@browserbasehq/stagehand';
import { Memory } from '@mastra/memory';
import { LibSQLStore } from '@mastra/libsql';

class StagehandSessionManager {
  // 10分
  constructor() {
    this.stagehand = null;
    this.initialized = false;
    this.lastUsed = Date.now();
    this.sessionTimeout = 10 * 60 * 1e3;
    setInterval(() => this.checkAndCleanupSession(), 60 * 1e3);
  }
  /**
   * StagehandSessionManager のシングルトンインスタンスを取得
   */
  static getInstance() {
    if (!StagehandSessionManager.instance) {
      StagehandSessionManager.instance = new StagehandSessionManager();
    }
    return StagehandSessionManager.instance;
  }
  /**
   * Stagehand が初期化されていることを保証し、インスタンスを返す
   */
  async ensureStagehand() {
    this.lastUsed = Date.now();
    try {
      if (!this.stagehand || !this.initialized) {
        console.log("Creating new Stagehand instance");
        this.stagehand = new Stagehand({
          apiKey: process.env.BROWSERBASE_API_KEY,
          projectId: process.env.BROWSERBASE_PROJECT_ID,
          env: "BROWSERBASE"
        });
        try {
          console.log("Initializing Stagehand...");
          await this.stagehand.init();
          console.log("Stagehand initialized successfully");
          this.initialized = true;
          return this.stagehand;
        } catch (initError) {
          console.error("Failed to initialize Stagehand:", initError);
          throw initError;
        }
      }
      try {
        const title = await this.stagehand.page.evaluate(() => document.title);
        console.log("Session check successful, page title:", title);
        return this.stagehand;
      } catch (error) {
        console.error("Session check failed:", error);
        if (error instanceof Error && (error.message.includes("Target page, context or browser has been closed") || error.message.includes("Session expired") || error.message.includes("context destroyed"))) {
          console.log("Browser session expired, reinitializing Stagehand...");
          this.stagehand = new Stagehand({
            apiKey: process.env.BROWSERBASE_API_KEY,
            projectId: process.env.BROWSERBASE_PROJECT_ID,
            env: "BROWSERBASE"
          });
          await this.stagehand.init();
          this.initialized = true;
          return this.stagehand;
        }
        throw error;
      }
    } catch (error) {
      this.initialized = false;
      this.stagehand = null;
      const errorMsg = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to initialize/reinitialize Stagehand: ${errorMsg}`);
    }
  }
  /**
   * 一定時間アイドル状態が続いた場合に Stagehand セッションを閉じる
   */
  async checkAndCleanupSession() {
    if (!this.stagehand || !this.initialized) return;
    const now = Date.now();
    if (now - this.lastUsed > this.sessionTimeout) {
      console.log("Cleaning up idle Stagehand session");
      try {
        await this.stagehand.close();
      } catch (error) {
        console.error(`Error closing idle session: ${error}`);
      }
      this.stagehand = null;
      this.initialized = false;
    }
  }
  /**
   * セッションを手動で閉じる
   */
  async close() {
    if (this.stagehand) {
      try {
        await this.stagehand.close();
      } catch (error) {
        console.error(`Error closing Stagehand session: ${error}`);
      }
      this.stagehand = null;
      this.initialized = false;
    }
  }
}
const sessionManager = StagehandSessionManager.getInstance();
const stagehandActTool = createTool({
  id: "web-act",
  description: "Take an action on a webpage using Stagehand",
  inputSchema: z.object({
    url: z.string().optional().describe("URL to navigate to (optional if already on a page)"),
    action: z.string().describe('Action to perform (e.g., "click sign in button", "type hello in search field")')
  }),
  outputSchema: z.object({
    success: z.boolean(),
    message: z.string()
  }),
  execute: async ({ context }) => {
    const stagehand = await sessionManager.ensureStagehand();
    const page = stagehand.page;
    try {
      if (context.url) {
        await page.goto(context.url);
      }
      if (context.action) {
        await page.act(context.action);
      }
      return {
        success: true,
        message: `Successfully performed: ${context.action}`
      };
    } catch (error) {
      throw new Error(`Stagehand action failed: ${error.message}`);
    }
  }
});
const stagehandObserveTool = createTool({
  id: "web-observe",
  description: "Observe elements on a webpage using Stagehand to plan actions",
  inputSchema: z.object({
    url: z.string().optional().describe("URL to navigate to (optional if already on a page)"),
    instruction: z.string().describe('What to observe (e.g., "find the sign in button")')
  }),
  outputSchema: z.array(z.any()).describe("Array of observable actions"),
  execute: async ({ context }) => {
    const stagehand = await sessionManager.ensureStagehand();
    const page = stagehand.page;
    try {
      if (context.url) {
        await page.goto(context.url);
      }
      return await page.observe(context.instruction);
    } catch (error) {
      throw new Error(`Stagehand observation failed: ${error.message}`);
    }
  }
});
const stagehandExtractTool = createTool({
  id: "web-extract",
  description: "Extract data from a webpage using Stagehand",
  inputSchema: z.object({
    url: z.string().optional().describe("URL to navigate to (optional if already on a page)"),
    instruction: z.string().describe('What to extract (e.g., "extract all product prices")'),
    schema: z.record(z.any()).optional().describe("Zod schema definition for data extraction")
  }),
  outputSchema: z.any().describe("Extracted data according to schema"),
  execute: async ({ context }) => {
    const stagehand = await sessionManager.ensureStagehand();
    const page = stagehand.page;
    try {
      if (context.url) {
        await page.goto(context.url);
      }
      const defaultSchema = {
        content: z.string()
      };
      return await page.extract({
        instruction: context.instruction,
        schema: z.object(context.schema || defaultSchema)
      });
    } catch (error) {
      throw new Error(`Stagehand extraction failed: ${error.message}`);
    }
  }
});

const memory = new Memory();
const webAgent = new Agent({
  name: "Web Assistant",
  instructions: `
	You are a helpful web assistant that can navigate websites and extract information.
    Use the stagehandActTool to perform actions on webpages.
    Use the stagehandObserveTool to find elements on webpages.
    Use the stagehandExtractTool to extract data from webpages.
  `,
  model: openai("gpt-4o"),
  tools: { stagehandActTool, stagehandObserveTool, stagehandExtractTool },
  memory
});

const mastra = new Mastra({
  agents: {
    webAgent
  },
  storage: new LibSQLStore({
    url: ":memory:"
  }),
  logger: createLogger({
    name: "Mastra",
    level: "info"
  })
});

export { mastra };
