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

import { ArkMethod } from "arkanalyzer";
import { BaseMetaData, MatcherCallback, MatcherTypes, MethodMatcher } from "homecheck";
import { RuleOptionSchema } from "./config/parseRuleOptions";
import { FeatureEnvyRuleOptions } from "./config/types";
import { BaseRuleChecker } from "./BaseRuleChecker";
import { buildFeatureEnvyFieldTypeMap, FeatureEnvyAnalyzer, FeatureEnvyMetrics, isNonMovableFeatureEnvyTarget } from "./feature-envy/analysis";
import { isArkUiMethod, shouldSkipMethod } from "./shared/ark";
import { PerfReporter } from "./perf";

// Heuristic detection for "Feature Envy" code smell: a method that tends to
// interact much more with another class than with its own.
const gMetaData: BaseMetaData = {
    severity: 2,
    ruleDocPath: "docs/feature-envy-check.md",
    description: "Method excessively uses members of another class (Feature Envy)."
};

const FEATURE_ENVY_OPTIONS_SCHEMA: RuleOptionSchema<FeatureEnvyRuleOptions> = {
    atfdThreshold: { type: "number", min: 0 },
    ldaThreshold: { type: "number", min: 0, max: 1 },
    cpfdThreshold: { type: "number", min: 0 }
};

const DEFAULT_OPTIONS: FeatureEnvyRuleOptions = {
    atfdThreshold: 4,
    ldaThreshold: 0.33,
    cpfdThreshold: 2
};

/**
 * Detects "Feature Envy" through ATFD/LDA/CPFD metrics recovered from CFG statements.
 */
export class FeatureEnvyCheck extends BaseRuleChecker<FeatureEnvyRuleOptions> {
    readonly metaData: BaseMetaData = gMetaData;

    protected readonly optionSchema = FEATURE_ENVY_OPTIONS_SCHEMA;
    protected readonly defaultOptions = DEFAULT_OPTIONS;

    // Match every method.
    private methodMatcher: MethodMatcher = {
        matcherType: MatcherTypes.METHOD,
        // HomeCheck File2Check 已经逐个 METHOD 派发；提供 match 可走新版
        // 直接回调通道，避免旧兼容分支再次全文件扫描形成 N×N 回调。
        match: () => true
    };

    /**
     * Register the method-level matcher for this checker.
     */
    public registerMatchers(): MatcherCallback[] {
        return [{ matcher: this.methodMatcher, callback: this.check }];
    }

    /**
     * Analyze a method's call targets and report if dominated by one foreign class.
     */
    public check = (targetMtd: ArkMethod) => {
        PerfReporter.time(this.constructor.name, 'check', () => {
            if (!this.shouldCheckMethod(targetMtd)) {
                return;
            }
            const methodName = targetMtd.getName() ?? "";
            if (shouldSkipMethod(methodName) || isArkUiMethod(targetMtd)) {
                return;
            }
            if (targetMtd.hasDecorator("Extend")) {
                this.checkExtension(targetMtd);
                return;
            }
            if (targetMtd.hasDecorator("Styles")) {
                return;
            }
            // AttributeModifier callbacks configure ArkUI attributes supplied by
            // the framework. Their calls cannot be moved to the attribute type.
            const declaringClass = targetMtd.getDeclaringArkClass();
            if (declaringClass?.getImplementedInterfaceNames().some((name) =>
                name === "AttributeModifier" || name.startsWith("AttributeModifier<"))) {
                return;
            }

            const body = targetMtd.getBody();
            if (!body) {
                return;
            }

            const stmts = body.getCfg().getStmts();
            if (!stmts.length) {
                return;
            }

            const selfClass = targetMtd.getSignature().getDeclaringClassSignature().getClassName();
            const analyzer = new FeatureEnvyAnalyzer(selfClass, buildFeatureEnvyFieldTypeMap(targetMtd));
            const analysis = analyzer.analyze(stmts);
            const { metrics, instanceMetrics, distinctInstanceMembers, pureMappingAdapter } = analysis;
            if (!metrics.dominantProvider || isNonMovableFeatureEnvyTarget(metrics.dominantProvider) || pureMappingAdapter) {
                return;
            }

            const { atfdThreshold, ldaThreshold, cpfdThreshold } = this.getOptions();
            if (metrics.atfd > atfdThreshold && metrics.lda < ldaThreshold && metrics.cpfd <= cpfdThreshold) {
                this.addIssueReport(targetMtd, metrics);
                return;
            }

            // The instance fallback discounts ancillary accesses, so demand
            // more evidence from the remaining receiver operations.
            const minimumInstanceAccesses = atfdThreshold + 3;
            if (distinctInstanceMembers < 2 || instanceMetrics.atfd < minimumInstanceAccesses) {
                return;
            }

            // Focus the fallback on repeated, movable instance behavior.
            // One receiver can also qualify when it accounts for at least
            // half of all such operations, even if several objects participate.
            const dominant = instanceMetrics.dominantAccesses > atfdThreshold
                && instanceMetrics.dominantAccesses * 2 >= instanceMetrics.atfd;
            if (instanceMetrics.lda < ldaThreshold && (instanceMetrics.cpfd <= cpfdThreshold || dominant)) {
                this.addIssueReport(targetMtd, instanceMetrics);
                return;
            }

            // When one typed receiver dominates even the unfiltered accesses,
            // use the original locality ratio. Pruning one-off operations is
            // useful for finding an owner, but shouldn't inflate that ratio.
            if (dominant && instanceMetrics.dominantAccesses * 2 >= metrics.atfd
                && metrics.lda < ldaThreshold) {
                this.addIssueReport(targetMtd, {
                    ...metrics,
                    dominantProvider: instanceMetrics.dominantProvider,
                    dominantAccesses: instanceMetrics.dominantAccesses
                });
            }
        });
    }
    /**
     * Long fluent extensions can couple appearance to a single widget attribute API.
     * Keep their advice and severity distinct from moving ordinary domain behavior.
     */
    private checkExtension(method: ArkMethod): void {
        const code = method.getCode();
        const widget = code && /@Extend\(\s*([\w$.]+)\s*\)/.exec(code)?.[1];
        if (!widget || !code) {
            return;
        }
        const attributes = new Set(Array.from(code.matchAll(/^\s*\.([\w$]+)\s*\(/gm), match => match[1]));
        if (attributes.size < 2 * (this.getOptions().atfdThreshold + 1)) {
            return;
        }
        const methodName = method.getName();
        this.reportIssue({
            ...this.getMethodPosition(method),
            methodName,
            severity: 1,
            description: "Method '" + methodName + "' concentrates " + attributes.size
                + " attribute operations on '" + widget + "'. Consider extracting a shared style or splitting the extension by purpose."
        });
    }

    private getMethodPosition(method: ArkMethod): { line: number; startCol: number; endCol: number; filePath: string } {
        const line = method.getLine() ?? 0;
        const startCol = method.getColumn() ?? 0;
        const endCol = startCol + (method.getName()?.length ?? 0);
        const filePath = method.getDeclaringArkFile()?.getFilePath() ?? "";
        return { line, startCol, endCol, filePath };
    }

    /**
     * Emit an IssueReport describing the detected Feature Envy.
     */
    private addIssueReport(method: ArkMethod, metrics: FeatureEnvyMetrics) {
        const { line, startCol, endCol, filePath } = this.getMethodPosition(method);
        const methodName = method.getName() ?? "<unknown>";
        const description = `Method '${methodName}' is feature-envious toward '${metrics.dominantProvider}' (ATFD=${metrics.atfd}, LDA=${metrics.lda.toFixed(2)}, CPFD=${metrics.cpfd}). Consider moving logic or introducing delegation.`;

        this.reportIssue({
            line,
            startCol,
            endCol,
            description,
            filePath,
            methodName,
        });
    }
}
