// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { dismissBeatGalerStartupLoader } from "../../src/features/startup/startupLoader";

afterEach(() => { document.body.innerHTML = ""; });

describe("startup loader dismissal", () => {
  it("removes only the startup loader element and tolerates its absence", () => {
    document.body.innerHTML = '<div id="beatgaler-startup-loader"></div><div id="root"></div>';
    dismissBeatGalerStartupLoader();
    expect(document.getElementById("beatgaler-startup-loader")).toBeNull();
    expect(document.getElementById("root")).not.toBeNull();
    expect(() => dismissBeatGalerStartupLoader()).not.toThrow();
  });
});
