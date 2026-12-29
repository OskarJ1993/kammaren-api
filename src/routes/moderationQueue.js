// Re-export service helper cleanly (queue HTTP routes live in routes/moderation.js)
export { recordModerationOutcome } from "../services/moderationQueue.js";
