// Extend the fixture bank in this isolated process only. Frozen v3/v4 files are immutable.
import {cases} from "./heldout_cases.mjs";
import {extra} from "./heldout_extra.mjs";
cases.push(...extra);
if(!process.argv.includes("--holdout") || !process.argv.includes("--full"))throw Error("Use --full --mixed --holdout");
if(process.argv.includes("--pi-root")) await import("./pi_execution_eval.mjs");
else await import("./execution_eval.mjs");
