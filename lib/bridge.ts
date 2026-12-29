import { arr, bool, method, obj, Server, str } from "@earendil-works/pi-roam/v1";
import { CollectionId } from "../contract.ts";
import { knowledge } from "../plugin.ts";

const SourceInput = obj({
	name: str({ min: 1, max: 100 }),
	url: str({ min: 1, max: 4096 }),
});

/** Worker-to-server bridge for tracking human Inbox approval of agent-proposed feed sources. */
export const KnowledgeBridge = knowledge.remote("bridge", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		trackAddSources: method(
			obj({
				request: str({ min: 1, max: 128 }),
				collection: CollectionId,
				sources: arr(SourceInput, { min: 1, max: 100 }),
			}),
			obj({ tracked: bool() }),
		),
	},
});
