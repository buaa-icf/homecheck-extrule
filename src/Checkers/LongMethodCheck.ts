/*
 * Copyright (c) 2024 Huawei Device Co., Ltd.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { ArkMethod, ts } from "arkanalyzer";
import { BaseMetaData, MethodMatcher, MatcherTypes, MatcherCallback } from "homecheck";
import { RuleOptionSchema } from "./config/parseRuleOptions";
import { LongMethodRuleOptions } from "./config/types";
import { BaseRuleChecker } from "./BaseRuleChecker";
import { isArkUiMethod, shouldSkipMethod } from "./shared";
import { PerfReporter } from "./perf";
import { Tokenizer } from "./FragmentDetection/Tokenizer";

const gMetaData: BaseMetaData = {
    severity: 2,
    ruleDocPath: "docs/long-method-check.md",
    description: 'Method is too long. Consider refactoring it into smaller methods for better readability and maintainability.'
};

const LONG_METHOD_OPTIONS_SCHEMA: RuleOptionSchema<LongMethodRuleOptions> = {
    maxStmts: { type: "number", min: 0 },
    maxLines: { type: "number", min: 0, allowNaN: true },
    maxUIStmtsSoft: { type: "number", min: 0 },
    maxUIStmtsHard: { type: "number", min: 0 }
};

const DEFAULT_OPTIONS: LongMethodRuleOptions = {
    maxStmts: Number.NaN,
    maxLines: Number.NaN,
    maxUIStmtsSoft: Number.NaN,
    maxUIStmtsHard: Number.NaN
};

/**
 * Long Method 检测规则
 *
 * 检测方法是否过长，过长的方法通常存在以下问题：
 * 1. 难以理解和维护
 * 2. 包含多个职责，违反单一职责原则
 * 3. 难以测试和复用
 *
 * 阈值策略：
 * - 普通函数：默认 50 行代码
 * - UI 组装/渲染/构建类函数（build、@Builder、含 ViewTree 的方法等）：
 *   - 软阈值：80 行代码（severity 降为 warning）
 *   - 硬阈值：120 行代码（保持原 severity）
 *
 * 可通过 ruleConfig.json 配置各阈值参数
 */
export class LongMethodCheck extends BaseRuleChecker<LongMethodRuleOptions> {
    readonly metaData: BaseMetaData = gMetaData;

    protected readonly optionSchema = LONG_METHOD_OPTIONS_SCHEMA;
    protected readonly defaultOptions = DEFAULT_OPTIONS;

    private readonly DEFAULT_MAX_LINES = 50;
    private readonly DEFAULT_MAX_UI_LINES_SOFT = 80;
    private readonly DEFAULT_MAX_UI_LINES_HARD = 120;

    // 匹配所有方法
    private methodMatcher: MethodMatcher = {
        matcherType: MatcherTypes.METHOD,
        // 避免 File2Check 的旧 matcher 兼容分支对每个方法再次扫描全文件。
        match: () => true
    };

    public registerMatchers(): MatcherCallback[] {
        const matchMethodCb: MatcherCallback = {
            matcher: this.methodMatcher,
            callback: this.check
        };
        return [matchMethodCb];
    }

    public check = (targetMtd: ArkMethod) => {
        PerfReporter.time(this.constructor.name, 'check', () => {
            if (!this.shouldCheckMethod(targetMtd)) {
                return;
            }
            const codeLineCount = this.countMethodCodeLines(targetMtd);

            if (isArkUiMethod(targetMtd)) {
                this.checkUIMethod(targetMtd, codeLineCount);
            } else {
                this.checkNormalMethod(targetMtd, codeLineCount);
            }
        });
    }

    private checkNormalMethod(method: ArkMethod, codeLineCount: number): void {
        const maxLines = this.getMaxCodeLinesFromConfig();
        if (codeLineCount > maxLines) {
            this.addIssueReport(method, codeLineCount, maxLines);
            return;
        }

        // Compact but branch-heavy methods can be hard to maintain even when layout
        // keeps the physical length below the limit. Do not flag small methods here.
        const options = this.getOptions();
        if (shouldSkipMethod(method.getName()) || Number.isFinite(options.maxLines) || Number.isFinite(options.maxStmts)
            || codeLineCount < Math.ceil(maxLines * 2 / 3)) {
            return;
        }
        const code = method.getCode();
        const weightedLines = code ? codeLineCount + countDecisionWeight(code) : codeLineCount;
        if (weightedLines > maxLines) {
            this.addIssueReport(method, codeLineCount, maxLines, 1, weightedLines);
        }
    }

    private checkUIMethod(method: ArkMethod, codeLineCount: number): void {
        const { softLimit, hardLimit } = this.getUIThresholdsFromConfig();

        if (codeLineCount > hardLimit) {
            this.addIssueReport(method, codeLineCount, hardLimit);
        } else if (codeLineCount > softLimit) {
            this.addIssueReport(method, codeLineCount, softLimit, 1);
        }
    }

    /**
     * 从配置中获取普通方法的最大代码行数阈值
     */
    private getMaxCodeLinesFromConfig(): number {
        const option = this.getOptions();

        if (Number.isFinite(option.maxLines)) {
            return option.maxLines;
        }
        if (Number.isFinite(option.maxStmts)) {
            return option.maxStmts;
        }

        return this.DEFAULT_MAX_LINES;
    }

    private getUIThresholdsFromConfig(): { softLimit: number; hardLimit: number } {
        const option = this.getOptions();

        const softLimit = Number.isFinite(option.maxUIStmtsSoft)
            ? option.maxUIStmtsSoft
            : this.DEFAULT_MAX_UI_LINES_SOFT;

        const hardLimit = Number.isFinite(option.maxUIStmtsHard)
            ? option.maxUIStmtsHard
            : this.DEFAULT_MAX_UI_LINES_HARD;

        return { softLimit, hardLimit };
    }

    /**
     * 计算方法的代码行数。
     * 优先使用源码文本统计非空且非纯大括号行；若源码缺失则回退到 CFG 节点数。
     */
    private countMethodCodeLines(method: ArkMethod): number {
        const code = method.getCode();
        if (code) {
            return countNonCommentCodeLines(code);
        }

        const body = method.getBody();
        if (!body) {
            return 0;
        }

        return body.getCfg().getStmts().length;
    }

    private addIssueReport(
        method: ArkMethod,
        actualLines: number,
        maxLines: number,
        severityOverride?: number,
        weightedLines?: number
    ): void {
        const { line, column: startCol } = getDeclarationPosition(method);
        const endCol = startCol + method.getName().length;
        const filePath = method.getDeclaringArkFile()?.getFilePath() ?? '';
        const methodName = method.getName() ?? '';
        const measurement = weightedLines === undefined
            ? `${actualLines} lines`
            : `${weightedLines} weighted lines from ${actualLines} code lines`;
        const description = `Method '${methodName}' is too long. Consider refactoring. (Current: ${measurement}, Max: ${maxLines})`;

        this.reportIssue({
            line,
            startCol,
            endCol,
            description,
            filePath,
            methodName,
            severity: severityOverride !== undefined ? severityOverride : undefined,
        });
    }
}

function getDeclarationPosition(method: ArkMethod): { line: number; column: number } {
    const line = method.getLine() ?? 0;
    const column = method.getColumn() ?? 0;
    const code = method.getCode();
    if (!code?.trimStart().startsWith("@")) {
        return { line, column };
    }
    const declaration = ts.createSourceFile("method.ets", "class Scope {\n" + code + "\n}", ts.ScriptTarget.Latest);
    const scope = declaration.statements[0];
    if (!scope || !ts.isClassDeclaration(scope)) {
        return { line, column };
    }
    const member = scope.members.find(candidate => candidate.name?.getText(declaration) === method.getName());
    if (!member?.name) {
        return { line, column };
    }
    const position = declaration.getLineAndCharacterOfPosition(member.name.getStart(declaration));
    return { line: line + position.line - 1, column: position.character + (position.line === 1 ? column : 0) };
}

const DECISION_TOKENS = new Set(["if", "for", "while", "case", "catch"]);
const BOOLEAN_BRANCH_TOKENS = new Set(["&&", "||"]);
const METHOD_TOKENIZER = new Tokenizer();

function countDecisionWeight(code: string): number {
    let weight = 0;
    for (const token of METHOD_TOKENIZER.tokenize(code)) {
        if (DECISION_TOKENS.has(token.value)) {
            weight += 2;
        } else if (BOOLEAN_BRANCH_TOKENS.has(token.value)) {
            weight++;
        }
    }
    return weight;
}

function countNonCommentCodeLines(code: string): number {
    let lines = 0;
    let inBlockComment = false;
    let inString: "'" | '"' | "`" | "" = "";
    let escaped = false;
    let nonWhitespaceCount = 0;
    let onlyBrace = true;

    const accept = (char: string): void => {
        if (!/\s/.test(char)) {
            nonWhitespaceCount++;
            if (char !== "{" && char !== "}") {
                onlyBrace = false;
            }
        }
    };

    const finishLine = (): void => {
        if (nonWhitespaceCount > 0 && !(nonWhitespaceCount === 1 && onlyBrace)) {
            lines++;
        }
        nonWhitespaceCount = 0;
        onlyBrace = true;
    };

    for (let i = 0; i < code.length; i++) {
        const current = code[i];
        const next = code[i + 1] ?? "";

        if (current === "\r" || current === "\n") {
            finishLine();
            if (current === "\r" && next === "\n") {
                i++;
            }
            continue;
        }

        if (inBlockComment) {
            if (current === "*" && next === "/") {
                inBlockComment = false;
                i++;
            }
            continue;
        }

        if (inString) {
            accept(current);
            if (escaped) {
                escaped = false;
                continue;
            }
            if (current === "\\") {
                escaped = true;
                continue;
            }
            if (current === inString) {
                inString = "";
            }
            continue;
        }

        if (current === "/" && next === "/") {
            while (i < code.length && code[i] !== "\n" && code[i] !== "\r") {
                i++;
            }
            if (i < code.length) {
                finishLine();
                if (code[i] === "\r" && code[i + 1] === "\n") {
                    i++;
                }
            }
            continue;
        }

        if (current === "/" && next === "*") {
            inBlockComment = true;
            i++;
            continue;
        }

        if (current === "'" || current === '"' || current === "`") {
            inString = current;
        }
        accept(current);
    }

    finishLine();
    return lines;
}
