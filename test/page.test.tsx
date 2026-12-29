import assert from "node:assert/strict";
import { it } from "node:test";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { fireEvent, waitFor } from "@testing-library/dom";
import { Collection, View } from "../contract.ts";

it("imports feeds from generic JSON and hides management for viewers", async () => {
	const page = await componentPage({ as: "admin" });
	const id = await page.make(Collection, { name: "News", input: {} });
	page.show(id, View);
	await page.user.click(await page.screen.findByRole("button", { name: "Import JSON" }));
	const input = await page.screen.findByLabelText("Sources JSON");
	fireEvent.change(input, {
		target: { value: '[{"name":"Example Feed","url":"https://example.org/feed"}]' },
	});
	await page.screen.findByLabelText(/Example Feed/);
	await page.user.click(await page.screen.findByRole("button", { name: "Confirm import" }));
	await page.screen.findByRole("button", { name: "Pause" });
	await page.screen.findByRole("button", { name: "Enable folder polling" });
	await page.user.click(await page.screen.findByRole("button", { name: "Add folder" }));
	await page.screen.findByText(/No authorized folders available/);
	await page.setRole("viewer");
	await waitFor(() => assert.equal(page.screen.queryByRole("button", { name: "Pause" }), null));
	assert.equal(page.screen.queryByRole("button", { name: "Add folder" }), null);
	assert.equal(page.screen.queryByRole("button", { name: "Enable folder polling" }), null);
	await page.screen.findByRole("button", { name: "Today" });
	await page.screen.findByRole("button", { name: "Events" });
});
