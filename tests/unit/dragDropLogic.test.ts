import { equal, runSuite } from "../helpers/testHarness.js";
import { preferredExternalDropEffect } from "../../src/features/dragdrop/externalDropEffect.js";

runSuite("Drag/drop effect negotiation", [
  ["link-only source uses link", () => equal(preferredExternalDropEffect("link"), "link", "link-only source")],
  ["linkMove uses link", () => equal(preferredExternalDropEffect("linkMove"), "link", "linkMove source")],
  ["move-only source uses move", () => equal(preferredExternalDropEffect("move"), "move", "move-only source")],
  ["none stays none", () => equal(preferredExternalDropEffect("none"), "none", "none source")],
  ["copy uses copy", () => equal(preferredExternalDropEffect("copy"), "copy", "copy source")],
  ["copyLink uses copy", () => equal(preferredExternalDropEffect("copyLink"), "copy", "copyLink source")],
  ["copyMove uses copy", () => equal(preferredExternalDropEffect("copyMove"), "copy", "copyMove source")],
  ["all uses copy", () => equal(preferredExternalDropEffect("all"), "copy", "all source")],
  ["uninitialized defaults to copy", () => equal(preferredExternalDropEffect("uninitialized"), "copy", "uninitialized source")],
]);
