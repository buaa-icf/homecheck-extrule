import { ArkFile } from "arkanalyzer";
import { StructuralCloneDetector } from "../src/Checkers/FragmentDetection/StructuralCloneDetector";
import { Tokenizer } from "../src/Checkers/FragmentDetection/Tokenizer";

describe("structural clone detection", () => {
    const file = { getFilePath: () => "scheduler.ets", getClasses: () => [] } as unknown as ArkFile;
    const tokenizer = new Tokenizer({ normalizeIdentifiers: true, normalizeLiterals: true });
    const first = "schedule(first); record(first); notify(first);";
    const second = "schedule(second); record(second); notify(second);";

    test("an exact renaming remains a clone after other names appear earlier in the file", () => {
        const detector = new StructuralCloneDetector(15);
        detector.addFile(file, tokenizer.tokenize("const unrelated = 0;\n" + first + "\n" + second));
        expect(detector.getMatches()).toContainEqual(expect.objectContaining({
            location1: expect.objectContaining({ startLine: 2, endLine: 2 }),
            location2: expect.objectContaining({ startLine: 3, endLine: 3 }),
            similarity: 1
        }));
    });

    test("a mismatched identifier binding does not qualify as an exact rename", () => {
        const detector = new StructuralCloneDetector(15);
        detector.addFile(file, tokenizer.tokenize(first + "\n" + "schedule(second); record(other); notify(second);"));
        expect(detector.getMatches()).toEqual([]);
    });

    test("identical syntax with unrelated operation names is not enough", () => {
        const detector = new StructuralCloneDetector(15);
        detector.addFile(file, tokenizer.tokenize(first + "\n" + "save(second); cancel(second); open(second);"));
        expect(detector.getMatches()).toEqual([]);
    });

    test("a repeated stretch of fluent attributes is not a detached clone", () => {
        const detector = new StructuralCloneDetector(15);
        const source = [
            "if (ready) layout()", "  .size(1).padding(2).width(3).color(4);",
            "const node = widget()", "  .size(5).padding(6).width(7).color(8);"
        ].join("\n");
        detector.addFile(file, tokenizer.tokenize(source));
        expect(detector.getMatches()).toEqual([]);
    });

    test("short dense data windows need distinct source lines to qualify", () => {
        const compressed = new StructuralCloneDetector(100);
        const expanded = new StructuralCloneDetector(100);
        const block = (verb: string, separator: string) =>
            Array.from({ length: 7 }, () => verb).join(separator);

        compressed.addFile(file, tokenizer.tokenize(block(first, " ") + "\n" + block(second, " ")));
        expect(compressed.getMatches()).toEqual([]);

        expanded.addFile(file, tokenizer.tokenize(block(first, "\n") + "\n" + block(second, "\n")));
        expect(expanded.getMatches()).toContainEqual(expect.objectContaining({ tokenCount: 100 }));
    });
});
