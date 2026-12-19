import { describe, expect, it } from "vitest";
import { COPY_BUTTON_INSET, COPY_BUTTON_SIZE, copyButtonPosition, translationFromDataset } from "../../src/readingCopy";

describe("copyButtonPosition", () => {
  it("places the button inside the block's top-right corner", () => {
    expect(
      copyButtonPosition(
        { left: 100, top: 200, right: 360, bottom: 240, width: 260, height: 40 },
        { width: 800, height: 600 }
      )
    ).toEqual({ left: 360 - COPY_BUTTON_SIZE - COPY_BUTTON_INSET, top: 200 + COPY_BUTTON_INSET });
  });

  it("places a table button outside the table's right edge", () => {
    expect(
      copyButtonPosition(
        { left: 100, top: 200, right: 360, bottom: 240, width: 260, height: 40 },
        { width: 800, height: 600 },
        "outside-right"
      )
    ).toEqual({ left: 360 + COPY_BUTTON_INSET, top: 200 + COPY_BUTTON_INSET });
  });

  it("clamps the button to the viewport", () => {
    expect(
      copyButtonPosition(
        { left: 0, top: 0, right: 900, bottom: 20, width: 900, height: 20 },
        { width: 800, height: 600 }
      )
    ).toEqual({ left: 800 - COPY_BUTTON_SIZE - 8, top: 8 });
    expect(
      copyButtonPosition(
        { left: 0, top: 590, right: 80, bottom: 620, width: 80, height: 30 },
        { width: 800, height: 600 }
      )
    ).toEqual({ left: 80 - COPY_BUTTON_SIZE - COPY_BUTTON_INSET, top: 600 - COPY_BUTTON_SIZE - 8 });
  });
});

describe("translationFromDataset", () => {
  it("returns the exact cached translation, including line breaks", () => {
    expect(translationFromDataset({ dualtranTr: "第一行\n第二行" })).toBe("第一行\n第二行");
  });

  it("returns null for missing or empty translations", () => {
    expect(translationFromDataset({})).toBeNull();
    expect(translationFromDataset({ dualtranTr: "" })).toBeNull();
  });
});
