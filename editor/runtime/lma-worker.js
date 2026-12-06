// Zed runs the LMA tool's worker. This entry sits under the editor's service
// worker scope so the runtime it imports keeps cross-origin isolation headers.
import '/lma/runtime/worker.js?v=lma-shared-1';
