import type pg from 'pg';
import type { AgentRunOptions, AgentRunResult } from '../agent.js';
import type { FeishuAlertParams, HumanAlertTracker } from '../alerts.js';
import type { WorkerConfig } from '../config.js';
import type { CustomTool, McpServiceConfig } from '../mcp.js';
import type { prepareBrowserRelay, releaseBrowserRelayPrepare, sendBrowserRelay } from '../relay.js';
import type { ConversationCoverage, HandoffResume, TicketDetails, TicketEligibility, TicketState } from '../ticket-context.js';

export interface ClaimedJob {
  job_id: string;
  ticket_id: number;
  generation: number;
  lease_owner: string;
  attempts: number;
  event_id: string;
  expected_event_id: string | null;
  is_operator_mention: boolean;
}

export type TicketRead = TicketDetails & { observedResume: HandoffResume | null; eligibility: TicketEligibility | null };

export interface ReadTicketOptions {
  signal?: AbortSignal;
  coverage?: ConversationCoverage;
  eligibility: boolean;
}

export interface JobDeps {
  pool: pg.Pool;
  config: WorkerConfig;
  openConnector: McpServiceConfig;
  tools: CustomTool[];
  activeJobs: ReadonlyMap<string, { jobId: string; ticketId: number }>;
  humanAlertTracker: HumanAlertTracker;
  now(): Date;
  readTicket(ticketId: number, options: ReadTicketOptions): Promise<TicketRead>;
  readEligibility(ticketId: number, state: TicketState | null, signal?: AbortSignal): Promise<TicketEligibility>;
  runAgent(options: AgentRunOptions): Promise<AgentRunResult>;
  sendAlert(params: FeishuAlertParams): Promise<boolean>;
  relay: {
    send: typeof sendBrowserRelay;
    prepare: typeof prepareBrowserRelay;
    release: typeof releaseBrowserRelayPrepare;
  };
}
