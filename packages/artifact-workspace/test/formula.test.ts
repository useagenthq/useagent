import { describe, expect, test } from "bun:test";
import {
  csvToWorkbook,
  evaluateWorkbook,
  FormulaWorkLimitError,
  renderCell,
  type SheetCell,
  type Workbook,
} from "../src";

/** Build a one- or two-sheet workbook from A1-keyed cell maps for the tests. */
function workbook(
  sheet1: Record<string, SheetCell>,
  sheet2?: Record<string, SheetCell>,
  sheet2Name = "Sheet2",
): Workbook {
  const sheets = [
    { id: "s1", name: "Sheet1", rowCount: 50, colCount: 12, cells: sheet1 },
    ...(sheet2 ? [{ id: "s2", name: sheet2Name, rowCount: 50, colCount: 12, cells: sheet2 }] : []),
  ];
  return { schemaVersion: 2 as const, sheets, activeSheetId: "s1" };
}

/** The computed display of a cell on sheet1. */
function display(cells: Record<string, SheetCell>, ref: string): string {
  return evaluateWorkbook(workbook(cells)).cell("s1", ref).display;
}

describe("arithmetic + precedence", () => {
  test("respects operator precedence and parentheses", () => {
    expect(display({ A1: { v: "", f: "=1+2*3" } }, "A1")).toBe("7");
    expect(display({ A1: { v: "", f: "=(1+2)*3" } }, "A1")).toBe("9");
    expect(display({ A1: { v: "", f: "=10/2-3" } }, "A1")).toBe("2");
    expect(display({ A1: { v: "", f: "=-2+5" } }, "A1")).toBe("3");
  });

  test("references pull numeric values, including numeric-string literals", () => {
    const cells = { A1: { v: 10 }, A2: { v: "5" }, A3: { v: "", f: "=A1+A2" } };
    expect(display(cells, "A3")).toBe("15");
  });

  test("division by zero is #DIV/0! and text arithmetic is #VALUE!", () => {
    expect(display({ A1: { v: "", f: "=1/0" } }, "A1")).toBe("#DIV/0!");
    expect(display({ A1: { v: "hello" }, A2: { v: "", f: "=A1*2" } }, "A2")).toBe("#VALUE!");
  });
});

describe("range functions", () => {
  const data = {
    A1: { v: 10 },
    A2: { v: 20 },
    A3: { v: 30 },
    A4: { v: "text" }, // ignored by numeric aggregates
  };

  test("SUM / AVG / MIN / MAX / COUNT over a range", () => {
    expect(display({ ...data, B1: { v: "", f: "=SUM(A1:A4)" } }, "B1")).toBe("60");
    expect(display({ ...data, B1: { v: "", f: "=AVG(A1:A3)" } }, "B1")).toBe("20");
    expect(display({ ...data, B1: { v: "", f: "=AVERAGE(A1:A3)" } }, "B1")).toBe("20");
    expect(display({ ...data, B1: { v: "", f: "=MIN(A1:A3)" } }, "B1")).toBe("10");
    expect(display({ ...data, B1: { v: "", f: "=MAX(A1:A3)" } }, "B1")).toBe("30");
    // COUNT counts only numeric cells; the text cell A4 is excluded.
    expect(display({ ...data, B1: { v: "", f: "=COUNT(A1:A4)" } }, "B1")).toBe("3");
  });

  test("AVG of no numbers is #DIV/0!", () => {
    expect(display({ A1: { v: "x" }, B1: { v: "", f: "=AVG(A1:A1)" } }, "B1")).toBe("#DIV/0!");
  });

  test("mixed scalar + range arguments", () => {
    expect(display({ A1: { v: 5 }, A2: { v: 5 }, B1: { v: "", f: "=SUM(A1:A2,10)" } }, "B1")).toBe("20");
  });
});

describe("IF + comparisons", () => {
  test("IF picks a branch by comparison", () => {
    expect(display({ A1: { v: 150 }, B1: { v: "", f: '=IF(A1>100,"High","Low")' } }, "B1")).toBe("High");
    expect(display({ A1: { v: 50 }, B1: { v: "", f: '=IF(A1>100,"High","Low")' } }, "B1")).toBe("Low");
  });

  test("comparison operators yield booleans", () => {
    expect(display({ A1: { v: "", f: "=2<>3" } }, "A1")).toBe("TRUE");
    expect(display({ A1: { v: "", f: "=2>=3" } }, "A1")).toBe("FALSE");
  });

  test("CSV numbers compare numerically end to end", () => {
    const parsed = csvToWorkbook("2.50,10");
    const sheet = parsed.sheets[0]!;
    const evaluation = evaluateWorkbook({
      ...parsed,
      sheets: [{
        ...sheet,
        colCount: 4,
        cells: {
          ...sheet.cells,
          C1: { v: "", f: "=A1>B1" },
          D1: { v: "", f: "=A1<B1" },
        },
      }],
    });

    expect(evaluation.cell("sheet-1", "C1").value).toBe(false);
    expect(evaluation.cell("sheet-1", "C1").display).toBe("FALSE");
    expect(evaluation.cell("sheet-1", "D1").value).toBe(true);
    expect(evaluation.cell("sheet-1", "D1").display).toBe("TRUE");
  });

  test("CSV integers compare numerically end to end", () => {
    const parsed = csvToWorkbook("10,9");
    const sheet = parsed.sheets[0]!;
    const evaluation = evaluateWorkbook({
      ...parsed,
      sheets: [{
        ...sheet,
        colCount: 3,
        cells: { ...sheet.cells, C1: { v: "", f: "=A1>B1" } },
      }],
    });

    expect(evaluation.cell("sheet-1", "C1").value).toBe(true);
    expect(evaluation.cell("sheet-1", "C1").display).toBe("TRUE");
  });

  test("a blank cell equals numeric zero", () => {
    const evaluation = evaluateWorkbook(workbook({ A1: { v: "", f: "=A2=0" } }));
    expect(evaluation.cell("s1", "A1").value).toBe(true);
  });

  test("a blank cell is less than numeric one", () => {
    const evaluation = evaluateWorkbook(workbook({ A1: { v: "", f: "=A2<1" } }));
    expect(evaluation.cell("s1", "A1").value).toBe(true);
  });

  test("a literal empty cell is blank in numeric comparisons", () => {
    const evaluation = evaluateWorkbook(workbook({
      A1: { v: "", f: "=A2=0" },
      A2: { v: "" },
      B1: { v: "", f: "=A2<1" },
    }));

    expect(evaluation.cell("s1", "A1").value).toBe(true);
    expect(evaluation.cell("s1", "A1").display).toBe("TRUE");
    expect(evaluation.cell("s1", "B1").value).toBe(true);
    expect(evaluation.cell("s1", "B1").display).toBe("TRUE");
  });

  test("numeric zero equals a blank cell in the other direction", () => {
    const evaluation = evaluateWorkbook(workbook({ A1: { v: "", f: "=0=A2" } }));
    expect(evaluation.cell("s1", "A1").value).toBe(true);
  });

  test("empty text does not equal numeric zero", () => {
    const evaluation = evaluateWorkbook(workbook({
      A1: { v: "", f: '=""=0' },
      B1: { v: "", f: '=IF(FALSE,1,"")' },
      C1: { v: "", f: "=B1=0" },
    }));
    expect(evaluation.cell("s1", "A1").value).toBe(false);
    expect(evaluation.cell("s1", "B1").value).toBe("");
    expect(evaluation.cell("s1", "C1").value).toBe(false);
  });

  test("a blank cell keeps string comparison behavior against text", () => {
    const evaluation = evaluateWorkbook(workbook({
      A1: { v: "", f: '=A2=""' },
      B1: { v: "", f: '=A2<"text"' },
    }));
    expect(evaluation.cell("s1", "A1").value).toBe(true);
    expect(evaluation.cell("s1", "B1").value).toBe(true);
  });
});

describe("cross-sheet references", () => {
  test("resolves Sheet2!A1 in a formula", () => {
    const evaluation = evaluateWorkbook(
      workbook({ A1: { v: "", f: "=Sheet2!A1*2" } }, { A1: { v: 21 } }),
    );
    expect(evaluation.cell("s1", "A1").display).toBe("42");
  });

  test("resolves a quoted sheet name without apostrophes", () => {
    const book = workbook(
      { A1: { v: "", f: "='Quarter One'!A1*2" } },
      { A1: { v: 21 } },
      "Quarter One",
    );

    expect(evaluateWorkbook(book).cell("s1", "A1").display).toBe("42");
  });

  test("resolves a doubled apostrophe in a quoted sheet name", () => {
    const book = workbook(
      { A1: { v: "", f: "='O''Brien'!A1*2" } },
      { A1: { v: 21 } },
      "O'Brien",
    );

    expect(evaluateWorkbook(book).cell("s1", "A1").display).toBe("42");
  });

  test("resolves a range on a quoted sheet name with an apostrophe", () => {
    const book = workbook(
      { A1: { v: "", f: "=SUM('O''Brien'!A1:A2)" } },
      { A1: { v: 20 }, A2: { v: 22 } },
      "O'Brien",
    );

    expect(evaluateWorkbook(book).cell("s1", "A1").display).toBe("42");
  });

  test("resolves two doubled apostrophes in one quoted sheet name", () => {
    const book = workbook(
      { A1: { v: "", f: "='Rock ''n'' Roll'!A1*2" } },
      { A1: { v: 21 } },
      "Rock 'n' Roll",
    );

    expect(evaluateWorkbook(book).cell("s1", "A1").display).toBe("42");
  });

  test("an unterminated quoted sheet name with an escaped apostrophe is #ERR!", () => {
    const book = workbook(
      { A1: { v: "", f: "='O''Brien!A1" } },
      { A1: { v: 21 } },
      "O'Brien",
    );

    expect(evaluateWorkbook(book).cell("s1", "A1").display).toBe("#ERR!");
  });

  test("an unknown sheet name is #REF!", () => {
    expect(display({ A1: { v: "", f: "=Nope!A1" } }, "A1")).toBe("#REF!");
  });
});

describe("errors", () => {
  test("a direct self-reference is a cycle", () => {
    expect(display({ A1: { v: "", f: "=A1+1" } }, "A1")).toBe("#CYCLE!");
  });

  test("a mutual reference cycle is #CYCLE! for both cells", () => {
    const cells = { A1: { v: "", f: "=B1" }, B1: { v: "", f: "=A1" } };
    expect(display(cells, "A1")).toBe("#CYCLE!");
    expect(display(cells, "B1")).toBe("#CYCLE!");
  });

  test("an unknown function is #NAME? and malformed syntax is #ERR!", () => {
    expect(display({ A1: { v: "", f: "=VLOOKUP(A2,A1:B2,2)" } }, "A1")).toBe("#NAME?");
    expect(display({ A1: { v: "", f: "=1+" } }, "A1")).toBe("#ERR!");
  });

  test("an unterminated string literal is #ERR!", () => {
    expect(display({ A1: { v: "", f: '="Quarterly report' } }, "A1")).toBe("#ERR!");
    expect(display({ A1: { v: "", f: '="a""b' } }, "A1")).toBe("#ERR!");
    expect(display({ A1: { v: "", f: '="a""' } }, "A1")).toBe("#ERR!");
  });

  test("a terminated string may contain a doubled quote", () => {
    expect(display({ A1: { v: "", f: '="a""b"' } }, "A1")).toBe('a"b');
  });

  test("an error in a range propagates through SUM", () => {
    const cells = { A1: { v: "", f: "=1/0" }, B1: { v: "", f: "=SUM(A1:A2)" } };
    expect(display(cells, "B1")).toBe("#DIV/0!");
  });
});

describe("work bound", () => {
  // B1 reads itself and A1:A2 (3 reads); C1 reads itself, B1 and A1 (3 more).
  const cells = {
    A1: { v: 1 },
    A2: { v: 2 },
    B1: { v: "", f: "=SUM(A1:A2)" },
    C1: { v: "", f: "=B1+A1" },
  };

  test("an evaluation stops once it has read its bound of cells; with none it computes everything", () => {
    const bounded = evaluateWorkbook(workbook(cells), { maxCellReads: 3 });
    expect(bounded.cell("s1", "B1").display).toBe("3");
    expect(() => bounded.cell("s1", "C1")).toThrow(FormulaWorkLimitError);
    // A literal needs no formula work, and a formula computed before the bound keeps its value.
    expect(bounded.cell("s1", "A2").display).toBe("2");
    expect(bounded.cell("s1", "B1").display).toBe("3");
    expect(evaluateWorkbook(workbook(cells)).cell("s1", "C1").display).toBe("4");
  });

  test("a formula the bound stops mid-range is not an error", () => {
    expect(() => evaluateWorkbook(workbook(cells), { maxCellReads: 2 }).cell("s1", "B1")).toThrow(FormulaWorkLimitError);
  });

  test("text counts once more per 64 characters each time it is read", () => {
    const text = { A1: { v: "x".repeat(640) }, B1: { v: "", f: "=SUM(A1,A1)" } };
    // B1 reads itself, then A1 twice at 1 + 640 / 64 = 11 each: 23 in all.
    expect(evaluateWorkbook(workbook(text), { maxCellReads: 23 }).cell("s1", "B1").display).toBe("0");
    expect(() => evaluateWorkbook(workbook(text), { maxCellReads: 22 }).cell("s1", "B1")).toThrow(FormulaWorkLimitError);
  });
});

describe("references past any sheet", () => {
  // A column label this long parses to Infinity, and so does a row this long.
  const column = "Z".repeat(300);
  const row = "9".repeat(400);

  test("read blank, or make a range too large, instead of never finishing", () => {
    expect(display({ A1: { v: "", f: `=${column}1` } }, "A1")).toBe("");
    expect(display({ A1: { v: "", f: `=${column}1=0` } }, "A1")).toBe("TRUE");
    expect(display({ A1: { v: "", f: `=SUM(${column}1:${column}1)` } }, "A1")).toBe("#VALUE!");
    expect(display({ A1: { v: "", f: `=SUM(A${row}:A${row})` } }, "A1")).toBe("#VALUE!");
    // 30 letters: a finite column past 2^53, where adding one changes nothing.
    const far = "Z".repeat(30);
    expect(display({ A1: { v: "", f: `=SUM(${far}1:${far}1)` } }, "A1")).toBe("0");
    expect(display({ A1: { v: 5 }, A2: { v: "", f: "=SUM(A1:ZZZ1)" } }, "A2")).toBe("5");
    // A long but finite label is past the sheet too: blank, which equals 0.
    expect(display({ A1: { v: "", f: `=IF(${"O".repeat(218)}1=0,1,0)` } }, "A1")).toBe("1");
    // A range wholly to the right of the sheet adds nothing.
    expect(display({ A1: { v: 5 }, A2: { v: "", f: "=SUM(IW1:IW10000,A1)" } }, "A2")).toBe("5");
  });

  test("numbers are recognised as before, and a long run of digits ending in a letter is checked quickly", () => {
    const before = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
    for (const text of ["1", "1.", ".5", "+1.5", "-1e5", "1.E-5", ".5e+2", "1.2.3", "e5", ".", "-.", "1e", "12x", "0x10", "Infinity"]) {
      expect(renderCell({ v: text }, text).numeric).toBe(before.test(text));
    }
    const digits = `${"1".repeat(8_191)}x`;
    const started = performance.now();
    for (let index = 0; index < 100; index += 1) expect(renderCell({ v: digits }, digits).numeric).toBe(false);
    // The backtracking pattern took seconds for these 100 cells; this takes milliseconds.
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("number formatting", () => {
  test("applies currency, percent, and decimal formats to numeric values", () => {
    expect(display({ A1: { v: 1200000, fmt: { numFmt: "currency" } } }, "A1")).toBe("$1,200,000.00");
    expect(display({ A1: { v: 0.35, fmt: { numFmt: "percent" } } }, "A1")).toBe("35%");
    // A repeating ratio rounds to two decimals rather than a long tail.
    expect(
      display(
        { A1: { v: 1420000 }, A2: { v: 3720000 }, B1: { v: "", f: "=A1/A2", fmt: { numFmt: "percent" } } },
        "B1",
      ),
    ).toBe("38.17%");
    expect(display({ A1: { v: 3.14159, fmt: { numFmt: "0.00" } } }, "A1")).toBe("3.14");
    expect(display({ A1: { v: 3.7, fmt: { numFmt: "0" } } }, "A1")).toBe("4");
  });

  test("a formula result is formatted and float noise is trimmed", () => {
    expect(display({ A1: { v: "", f: "=0.1+0.2" } }, "A1")).toBe("0.3");
    expect(
      display({ A1: { v: 100 }, A2: { v: 3 }, B1: { v: "", f: "=A1/A2", fmt: { numFmt: "0.00" } } }, "B1"),
    ).toBe("33.33");
  });

  test("a numeric format on non-numeric text shows the text unchanged", () => {
    expect(display({ A1: { v: "hello", fmt: { numFmt: "currency" } } }, "A1")).toBe("hello");
  });
});
