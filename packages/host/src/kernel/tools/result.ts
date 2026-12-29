export interface VisionImageRef {
  path: string;
  mimeType: string;
  width?: number;
  height?: number;
  sizeBytes?: number;
  observationNote?: string;
}

export interface ToolExecutionResult {
  output: unknown;
  isError?: boolean;
  /** Images attached strictly to the model's multimodal visual context (never auto-posted to user chat). */
  visionAttachments?: VisionImageRef[];
  /** When true, `imageAttachment` is delivered to chat UI only and NOT fed back into LLM vision context. */
  skipImageVisionFeedback?: boolean;
  imageAttachment?: {
    path: string;
    fileName: string;
    mimeType: string;
    width: number;
    height: number;
    sizeBytes: number;
    caption?: string;
  };
  fileAttachment?: {
    path: string;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    caption?: string;
  };
  voiceAttachment?: {
    path: string;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    durationMs: number;
    transcript: string;
  };
  videoAttachment?: {
    path: string;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    caption?: string;
  };
  handoffCard?: {
    boxId: string;
    vncUrl: string;
    reason: string;
  };
  renderedCard?: {
    cardType: string;
    title?: string;
    subtitle?: string;
    summary?: string;
    data: Record<string, unknown>;
  };
}
