import * as core from "@actions/core";
import { createClient } from "./client.js";
import { DEFAULT_BASE_URL } from "./inputs.js";
import { closeMessage, closeWindow } from "./maintenance.js";
import { STATE_CLOSE, STATE_WINDOW_ID } from "./state.js";
import { errorMessage } from "./util.js";

/**
 * Runs when the job ends — after success, failure or cancellation — and
 * closes the window that `command: maintenance` opened. Nothing to do for
 * every other command. A failure here is reported but does not fail the
 * job: the window still ends on its own at the end of `duration`.
 */
export async function post(): Promise<void> {
	const id = core.getState(STATE_WINDOW_ID);
	if (!id) return;
	const rawKey = core.getInput("api-key");
	if (rawKey) core.setSecret(rawKey.trim());
	const close = core.getState(STATE_CLOSE) === "delete" ? "delete" : "end";
	try {
		const client = createClient({
			apiKey: rawKey.trim(),
			baseUrl: (core.getInput("base-url") || DEFAULT_BASE_URL).replace(
				/\/+$/,
				"",
			),
		});
		const { outcome, window, detail } = await closeWindow(client, id, close);
		core.info(closeMessage(outcome, id, window?.name, detail));
	} catch (error) {
		core.error(
			`Could not close maintenance window ${id}: ${errorMessage(error)}. It ends on its own when its duration is over; close it earlier on the Maintenance page.`,
			{ title: "WatchFor maintenance" },
		);
	}
}
