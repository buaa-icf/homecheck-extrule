import { ArkFile } from "arkanalyzer";
import { posix } from "node:path";
import { CloneMatcher } from "./CloneMatcher";
import { MergedClone } from "./CloneMerger";
import { FragmentLocation } from "./HashIndex";
import { buildQGramProfile, lcsSimilarity, qgramJaccard } from "./SimilarityScorer";
import { Token, TokenType } from "./Token";
import { Tokenizer } from "./Tokenizer";
import { isArkUiMethod, shouldSkipMethod } from "../shared";

export interface StructuralClone extends MergedClone {
    similarity: number;
}

interface MethodFragment {
    directory: string;
    location: MergedClone["location1"];
    exact: string[];
    normalized: string[];
    profile: Map<string, number>;
}

const MAX_REPRESENTATIVES = 32;
const METHOD_SIMILARITY = 0.8;
const SHORT_METHOD_SIMILARITY = 0.9;
const MIN_SHARED_OPERATIONS = 3;
const MAX_TOKENS_PER_SOURCE_LINE = 16;

// Keep these bounded searches separate from the linear-time exact index.
// Very common signatures are skipped rather than expanded quadratically.
export class StructuralCloneDetector {
    private readonly methods = new Map<string, MethodFragment[] | null>();
    private readonly repeats: StructuralClone[] = [];
    private readonly exactTokenizer = new Tokenizer();
    private readonly normalizedTokenizer = new Tokenizer({
        normalizeIdentifiers: true,
        normalizeLiterals: true
    });

    constructor(private readonly minimumTokens: number) {}

    public addFile(file: ArkFile, tokens: Token[]): void {
        this.findLocalRepeats(file.getFilePath(), tokens);
        this.indexMethods(file);
    }

    public getMatches(): StructuralClone[] {
        const matches = [...this.repeats];
        for (const fragments of this.methods.values()) {
            if (!fragments || fragments.length < 2) {
                continue;
            }
            for (let first = 0; first < fragments.length; first++) {
                for (let second = first + 1; second < fragments.length; second++) {
                    this.compareMethods(fragments[first], fragments[second], matches);
                }
            }
        }
        return matches;
    }

    private findLocalRepeats(file: string, tokens: Token[]): void {
        const window = this.minimumTokens;
        const minimumSourceLines = Math.ceil(window / MAX_TOKENS_PER_SOURCE_LINE);
        if (tokens.length < window * 2) {
            return;
        }
        // The primary index numbers names in whole-file order. Use a cheap
        // structural key to propose windows, then require a bijection of names
        // from the start of each individual fragment.
        const index = new CloneMatcher(window);
        const shapes = tokens.map(token => token.type === TokenType.IDENTIFIER
            ? { ...token, value: "__identifier__" }
            : token);
        index.processFile(shapes, file);
        for (const { locations } of index.getExactCloneGroups()) {
            if (locations.length > MAX_REPRESENTATIVES) {
                continue;
            }
            let lastEnd = -1;
            for (let first = 0; first < locations.length - 1; first++) {
                const left = locations[first];
                if (left.startIndex <= lastEnd || !startsExecutableFragment(tokens, left.startIndex)
                    || !spansSourceLines(tokens, left, window, minimumSourceLines)) {
                    continue;
                }
                const right = locations.slice(first + 1).find(candidate =>
                    candidate.startIndex >= left.startIndex + window
                    && candidate.startLine > left.endLine
                    && startsExecutableFragment(tokens, candidate.startIndex)
                    && spansSourceLines(tokens, candidate, window, minimumSourceLines)
                    && haveConsistentNames(tokens, left.startIndex, candidate.startIndex, window)
                );
                if (right) {
                    this.repeats.push({
                        location1: this.toWindow(left),
                        location2: this.toWindow(right),
                        tokenCount: window,
                        similarity: 1
                    });
                    lastEnd = left.startIndex + window - 1;
                }
            }
        }
        index.clear();
    }

    private toWindow(fragment: FragmentLocation): MergedClone["location1"] {
        return {
            file: fragment.file,
            startIndex: fragment.startIndex,
            endIndex: fragment.startIndex + this.minimumTokens - 1,
            startLine: fragment.startLine,
            endLine: fragment.endLine
        };
    }

    private indexMethods(file: ArkFile): void {
        const minimum = Math.ceil(this.minimumTokens * 0.75);
        const filePath = file.getFilePath();
        const directory = posix.dirname(filePath.split("\\").join("/"));
        for (const owner of file.getClasses?.() ?? []) {
            for (const method of owner.getMethods?.() ?? []) {
                const name = method.getName();
                const position = method.getImplOriginFullPosition?.();
                // The mandatory ArkUI entry point is a poor identity for near matches.
                // Exact matching still sees those bodies; named builders remain eligible.
                if (shouldSkipMethod(name) || (name === "build" && isArkUiMethod(method))
                    || !position || position.getLastLine() - position.getFirstLine() < 5) {
                    continue;
                }
                const bucket = this.methods.get(name);
                if (bucket === null) {
                    continue;
                }
                if (bucket?.length === MAX_REPRESENTATIVES) {
                    this.methods.set(name, null);
                    continue;
                }
                const code = method.getCode();
                if (!code) {
                    continue;
                }
                const exact = this.exactTokenizer.tokenize(code).map(token => token.value);
                if (exact.length < minimum || exact.length > this.minimumTokens * 4) {
                    continue;
                }
                const fragment: MethodFragment = {
                    directory,
                    exact,
                    normalized: this.normalizedTokenizer.tokenize(code).map(token => token.value),
                    profile: buildQGramProfile(exact, 3),
                    location: {
                        file: filePath,
                        startIndex: 0,
                        endIndex: exact.length - 1,
                        startLine: position.getFirstLine(),
                        endLine: position.getLastLine()
                    }
                };
                if (bucket) {
                    bucket.push(fragment);
                } else {
                    this.methods.set(name, [fragment]);
                }
            }
        }
    }

    private compareMethods(first: MethodFragment, second: MethodFragment, output: StructuralClone[]): void {
        const a = first.location;
        const b = second.location;
        if (a.file === b.file || first.directory !== second.directory
            || qgramJaccard(first.profile, second.profile) < 0.25) {
            return;
        }
        const normalizedMatch = first.normalized.length === second.normalized.length
            && first.normalized.every((token, index) => token === second.normalized[index]);
        const tokenCount = Math.min(first.exact.length, second.exact.length);
        const requiredSimilarity = tokenCount < this.minimumTokens ? SHORT_METHOD_SIMILARITY : METHOD_SIMILARITY;
        const similarity = normalizedMatch ? 1 : lcsSimilarity(first.exact, second.exact);
        if (similarity < requiredSimilarity) {
            return;
        }
        const [location1, location2] = a.file.localeCompare(b.file) <= 0 ? [a, b] : [b, a];
        output.push({ location1, location2, tokenCount, similarity });
    }
}

const STATEMENT_BOUNDARY = new Set([";", "{", "}"]);
const NON_STATEMENT_NAMES = new Set(["case", "default", "else", "catch", "finally"]);
const EXECUTABLE_KEYWORDS = new Set(["const", "let", "var", "if", "for", "while", "switch", "return", "throw", "await"]);

/**
 * Anchor each supplemental fragment at a statement, not at a property chain,
 * an array/record initializer entry, or a token partway through another line.
 */
function startsExecutableFragment(tokens: Token[], start: number): boolean {
    const head = tokens[start];
    const previous = tokens[start - 1];
    const next = tokens[start + 1]?.value;
    if ((previous?.line === head.line && !STATEMENT_BOUNDARY.has(previous.value))
        || (previous && (previous.value === "." || previous.value === "," || previous.value === "("
            || previous.value === "[" || previous.value === ":" || previous.value === "="))
        || NON_STATEMENT_NAMES.has(head.value) || next === ":") {
        return false;
    }
    return EXECUTABLE_KEYWORDS.has(head.value)
        || (head.type === TokenType.IDENTIFIER && (next === "." || next === "(" || next === "="))
        || (head.value === "this" && next === ".");
}

function spansSourceLines(tokens: Token[], fragment: FragmentLocation, length: number, minimum: number): boolean {
    if (fragment.endLine - fragment.startLine + 1 < minimum) {
        return false;
    }
    let previousLine = 0;
    let count = 0;
    for (let index = fragment.startIndex; index < fragment.startIndex + length; index++) {
        const line = tokens[index].line;
        if (line !== previousLine) {
            previousLine = line;
            if (++count >= minimum) {
                return true;
            }
        }
    }
    return false;
}

function haveConsistentNames(tokens: Token[], first: number, second: number, length: number): boolean {
    const forward = new Map<string, string>();
    const reverse = new Map<string, string>();
    const sharedOperations = new Set<string>();
    let operations = 0;
    let stableOperations = 0;
    for (let offset = 0; offset < length; offset++) {
        const a = tokens[first + offset];
        const b = tokens[second + offset];
        if (a.type !== TokenType.IDENTIFIER) {
            continue;
        }
        const prior = forward.get(a.value);
        if ((prior !== undefined && prior !== b.value)
            || (reverse.has(b.value) && reverse.get(b.value) !== a.value)) {
            return false;
        }
        forward.set(a.value, b.value);
        reverse.set(b.value, a.value);

        // A structural resemblance is weak evidence when the code invokes
        // entirely different operations. Keep the receiver's variable renames,
        // but require most operation names to agree.
        if ((offset > 0 && tokens[first + offset - 1].value === ".")
            || (offset < length - 1 && tokens[first + offset + 1].value === "(")) {
            operations++;
            if (a.value === b.value) {
                sharedOperations.add(a.value);
                stableOperations++;
            }
        }
    }
    return sharedOperations.size >= MIN_SHARED_OPERATIONS && stableOperations * 4 >= operations * 3;
}
