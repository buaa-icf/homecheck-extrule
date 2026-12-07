import { ArkAwaitExpr, ArkInstanceFieldRef, ArkMethod, ClassSignature, Stmt } from "arkanalyzer";
import { CheckerUtils } from "homecheck";

const IGNORED_TYPE_ALIASES = new Set([
    "string", "number", "boolean", "object", "array", "date", "math", "regexp", "json", "symbol", "bigint", "error", "promise",
    "record", "map", "set", "weakmap", "weakset", "null", "undefined", "void"
]);

const DEFAULT_IGNORED_CLASSES = new Set<string>([
    "String", "Number", "Boolean", "Object", "Array", "Date", "Math", "RegExp", "JSON", "Symbol", "BigInt", "Error", "Promise",
    "Record", "Map", "Set", "WeakMap", "WeakSet",
    "Function", "FunctionConstructor", "CallableFunction", "NewableFunction",
    "TypeError", "RangeError", "ReferenceError", "SyntaxError", "EvalError", "URIError",
    "ArrayBuffer", "SharedArrayBuffer", "DataView", "RegExpMatchArray",
    "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array",
    "Int32Array", "Uint32Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array",
    "StringConstructor", "NumberConstructor", "BooleanConstructor", "ObjectConstructor", "ArrayConstructor",
    "DateConstructor", "RegExpConstructor", "PromiseConstructor", "MapConstructor", "SetConstructor",
    "BigIntConstructor", "ErrorConstructor", "EvalErrorConstructor", "RangeErrorConstructor",
    "ReferenceErrorConstructor", "SyntaxErrorConstructor", "TypeErrorConstructor", "URIErrorConstructor",
    "ArrayBufferConstructor", "SharedArrayBufferConstructor", "DataViewConstructor",
    "Int8ArrayConstructor", "Uint8ArrayConstructor", "Uint8ClampedArrayConstructor",
    "Int16ArrayConstructor", "Uint16ArrayConstructor", "Int32ArrayConstructor", "Uint32ArrayConstructor",
    "Float32ArrayConstructor", "Float64ArrayConstructor", "BigInt64ArrayConstructor", "BigUint64ArrayConstructor",
    "WeakMapConstructor", "WeakSetConstructor", "WeakRefConstructor", "FinalizationRegistryConstructor"
]);

export interface FeatureEnvyMetrics {
    atfd: number;
    lda: number;
    cpfd: number;
    dominantProvider: string;
    dominantAccesses: number;
}

export interface FeatureEnvyAnalysisResult {
    metrics: FeatureEnvyMetrics;
    instanceMetrics: FeatureEnvyMetrics;
    distinctInstanceMembers: number;
    pureMappingAdapter: boolean;
}

type FieldAccessResult =
    | { kind: "local" }
    | { kind: "foreign"; provider: string; member: string }
    | { kind: "ignored" };

type ValueLike = {
    getName?: () => string;
    getType?: () => unknown;
    getDeclaringStmt?: () => Stmt | null;
} | null | undefined;

type FieldRefLike = {
    getBase?: () => ValueLike;
    getFieldName?: () => string;
};

type AssignStmtLike = Stmt & {
    getDef?: () => ValueLike;
    getRightOp?: () => ValueLike;
};

type TypeLike = {
    getClassSignature?: () => { getClassName?: () => string };
    getName?: () => string;
    toString?: () => string;
} | null | undefined;

type InvokeLike = Exclude<ReturnType<typeof CheckerUtils.getInvokeExprFromStmt>, null | undefined> & {};

function getValueName(value: ValueLike): string {
    return value?.getName?.() ?? "";
}

function getInvokeText(invoke: InvokeLike): string {
    return typeof (invoke as { toString?: () => string }).toString === "function"
        ? invoke.toString()
        : String(invoke);
}

function incrementCount(counter: Map<string, number>, key: string): void {
    counter.set(key, (counter.get(key) ?? 0) + 1);
}

function getClassNameFromType(type: TypeLike): string {
    if (!type) {
        return "";
    }

    const className = type.getClassSignature?.().getClassName?.() ?? "";
    if (className) {
        return className;
    }

    const unclearName = type.getName?.() ?? "";
    if (unclearName) {
        return unclearName;
    }

    return type.toString?.() ?? "";
}

function splitTopLevelTypeNames(typeName: string): string[] {
    const parts: string[] = [];
    let current = "";
    let angleDepth = 0;
    let parenDepth = 0;

    for (const char of typeName) {
        if (char === "<") {
            angleDepth++;
        } else if (char === ">" && angleDepth > 0) {
            angleDepth--;
        } else if (char === "(") {
            parenDepth++;
        } else if (char === ")" && parenDepth > 0) {
            parenDepth--;
        }

        if (char === "|" && angleDepth === 0 && parenDepth === 0) {
            const part = current.trim();
            if (part) {
                parts.push(part);
            }
            current = "";
            continue;
        }

        current += char;
    }

    const lastPart = current.trim();
    if (lastPart) {
        parts.push(lastPart);
    }

    return parts;
}

function unwrapTypeName(typeName: string): string {
    let normalized = typeName.trim();
    while (normalized.startsWith("(") && normalized.endsWith(")")) {
        normalized = normalized.slice(1, -1).trim();
    }
    return normalized;
}

function isIgnoredClassName(className: string, ignoredClasses: ReadonlySet<string>): boolean {
    if (!className) {
        return true;
    }

    const normalizedClassName = unwrapTypeName(className).replace(/^@built-in\/[^:]+:\s*/, "");
    const unionParts = splitTopLevelTypeNames(normalizedClassName);
    if (unionParts.length > 1) {
        return unionParts.every((part) => isIgnoredClassName(part, ignoredClasses));
    }

    const lowerClassName = normalizedClassName.toLowerCase();
    if (/^(?:readonly\s+)?(?:string|number|boolean|bigint)\[\]$/.test(lowerClassName)) {
        return true;
    }
    return normalizedClassName === "%unk"
        || normalizedClassName === "unknown"
        || normalizedClassName.startsWith("%")
        || ignoredClasses.has(normalizedClassName)
        || IGNORED_TYPE_ALIASES.has(lowerClassName);
}

export function isArrayProvider(className: string): boolean {
    const parts = splitTopLevelTypeNames(unwrapTypeName(className));
    return parts.length > 0 && parts.every((part) => {
        const name = unwrapTypeName(part);
        return name === "null" || name === "undefined"
            || /^(?:readonly\s+)?[^|]+\[\]$/.test(name)
            || /^(?:ReadonlyArray|Array)<.+>$/.test(name);
    });
}

// Keep metric collection intact: dropping accesses here could make an unrelated
// secondary provider dominant and create a new warning for the same method.
export function isNonMovableFeatureEnvyTarget(className: string): boolean {
    if (isIgnoredClassName(className, DEFAULT_IGNORED_CLASSES) || isArrayProvider(className)) {
        return true;
    }
    const parts = splitTopLevelTypeNames(unwrapTypeName(className));
    return parts.length > 0 && parts.every((part) => {
        const name = unwrapTypeName(part).replace(/^@[^:]+:\s*/, "");
        return /^(?:any|ESObject|never|unknown|console|hilog|Log|Logger|LogUtil|Console|HiLog)$/.test(name)
            || /^[A-Za-z_$][\w$]*Error$/.test(name)
            || isIgnoredClassName(name, DEFAULT_IGNORED_CLASSES);
    });
}

export function buildFeatureEnvyFieldTypeMap(method: ArkMethod): Map<string, string> {
    const fieldTypeMap = new Map<string, string>();
    const declaringClass = method.getDeclaringArkClass();
    if (!declaringClass) {
        return fieldTypeMap;
    }

    for (const field of declaringClass.getFields()) {
        const fieldName = field.getName?.() ?? "";
        if (!fieldName) {
            continue;
        }
        fieldTypeMap.set(fieldName, getClassNameFromType(field.getType?.()));
    }

    return fieldTypeMap;
}

export class FeatureEnvyAnalyzer {
    constructor(
        private readonly selfClass: string,
        private readonly fieldTypeMap: Map<string, string>,
        private readonly ignoredClasses: ReadonlySet<string> = DEFAULT_IGNORED_CLASSES
    ) {}

    public analyze(stmts: Stmt[]): FeatureEnvyAnalysisResult {
        const evidence = this.collectMetrics(stmts);
        return {
            ...evidence,
            pureMappingAdapter: evidence.metrics.dominantProvider !== "" && this.isPureMappingAdapterMethod(stmts)
        };
    }

    private collectMetrics(stmts: Stmt[]): Omit<FeatureEnvyAnalysisResult, "pureMappingAdapter"> {
        let localDataAccesses = 0;
        const providerAccesses = new Map<string, number>();
        const instanceAccesses = new Map<string, number>();
        const isDomainProvider = new Map<string, boolean>();
        const membersByProvider = new Map<string, Set<string>>();
        const releasedAcquisitions = this.collectReleasedAcquisitions(stmts);

        const countAccess = (provider: string, instance: boolean, member: string): void => {
            incrementCount(providerAccesses, provider);
            if (!instance) {
                return;
            }
            const movable = isDomainProvider.get(provider) ?? !isNonMovableFeatureEnvyTarget(provider);
            isDomainProvider.set(provider, movable);
            if (!movable) {
                return;
            }
            incrementCount(instanceAccesses, provider);
            if (member) {
                const members = membersByProvider.get(provider) ?? new Set<string>();
                members.add(member);
                membersByProvider.set(provider, members);
            }
        };

        for (const stmt of stmts) {
            const fieldAccess = this.classifyOwnedArrayAccess(stmt) ?? this.classifyFieldAccess(stmt);
            if (fieldAccess.kind === "local") {
                localDataAccesses++;
            } else if (fieldAccess.kind === "foreign") {
                countAccess(fieldAccess.provider, true, fieldAccess.member);
            }

            if (this.isLocalFieldWrite(stmt)) {
                localDataAccesses++;
            }

            this.forEachUniqueInvoke(stmt, (invoke) => {
                const provider = this.resolveInvokeProvider(invoke);
                if (this.isForeignProvider(provider)) {
                    const receiver = (invoke as { getBase?: () => ValueLike }).getBase?.();
                    const origin = receiver?.getDeclaringStmt?.();
                    const member = invoke.getMethodSignature()?.getMethodSubSignature?.()?.getMethodName?.() ?? "";
                    const lifecycleAccess = origin != null && releasedAcquisitions.has(origin);
                    countAccess(provider, !!receiver && !lifecycleAccess && !this.isConstructorInvoke(invoke), member);
                }
            });
        }

        // Treat calls to static utilities, logging, construction and container
        // navigation as context when judging where instance behavior belongs.
        const repeatedInstances = new Map([...instanceAccesses].filter(([, count]) => count > 1));
        return {
            metrics: this.buildMetrics(providerAccesses, localDataAccesses),
            instanceMetrics: this.buildMetrics(repeatedInstances, localDataAccesses),
            distinctInstanceMembers: [...repeatedInstances.keys()].reduce((total, provider) =>
                total + (membersByProvider.get(provider)?.size ?? 0), 0)
        };
    }

    /** Locally acquired and released resources are used through their protocol. */
    private collectReleasedAcquisitions(stmts: Stmt[]): Set<Stmt> {
        const released = new Set<Stmt>();
        for (const stmt of stmts) {
            const invoke = CheckerUtils.getInvokeExprFromStmt(stmt);
            const name = invoke?.getMethodSignature()?.getMethodSubSignature?.()?.getMethodName?.();
            if (name !== "close" && name !== "dispose") {
                continue;
            }
            const receiver = (invoke as { getBase?: () => ValueLike }).getBase?.();
            const origin = receiver?.getDeclaringStmt?.() as AssignStmtLike | undefined;
            const value = origin?.getRightOp?.();
            const acquisition = value instanceof ArkAwaitExpr
                ? (value.getPromise() as ValueLike)?.getDeclaringStmt?.()
                : origin;
            if (origin && acquisition && CheckerUtils.getInvokeExprFromStmt(acquisition)) {
                released.add(origin);
            }
        }
        return released;
    }

    private buildMetrics(providers: Map<string, number>, localAccesses: number): FeatureEnvyMetrics {
        let atfd = 0;
        for (const count of providers.values()) {
            atfd += count;
        }
        const total = localAccesses + atfd;
        const dominantProvider = this.findDominantProvider(providers);
        return {
            atfd,
            lda: total === 0 ? 1 : localAccesses / total,
            cpfd: providers.size,
            dominantProvider,
            dominantAccesses: providers.get(dominantProvider) ?? 0,
        };
    }

    private isPureMappingAdapterMethod(stmts: Stmt[]): boolean {
        let sourceProvider = "";
        let targetBase = "";
        let mappedTransfers = 0;

        for (let i = 0; i < stmts.length; i++) {
            const stmt = stmts[i];
            if (typeof stmt.isBranch === "function" && stmt.isBranch()) {
                return false;
            }

            const fieldAccess = this.classifyFieldAccess(stmt);
            if (fieldAccess.kind === "local" || this.isLocalFieldWrite(stmt)) {
                return false;
            }

            if (fieldAccess.kind !== "foreign") {
                continue;
            }

            if (!sourceProvider) {
                sourceProvider = fieldAccess.provider;
            } else if (sourceProvider !== fieldAccess.provider) {
                return false;
            }

            const transferValueName = getValueName((stmt as AssignStmtLike).getDef?.() as ValueLike);
            const mappedTargetBase = this.getMappedTargetBase(stmts[i + 1], transferValueName);
            if (!mappedTargetBase) {
                return false;
            }

            if (!targetBase) {
                targetBase = mappedTargetBase;
            } else if (targetBase !== mappedTargetBase) {
                return false;
            }

            mappedTransfers++;
        }

        if (!sourceProvider || !targetBase || mappedTransfers === 0) {
            return false;
        }

        const freshAliases = this.collectFreshLocalAliases(stmts, targetBase);
        if (freshAliases.size === 0) {
            return false;
        }

        let terminalInvokeCount = 0;
        for (const stmt of stmts) {
            const allAccepted = this.forEachUniqueInvoke(stmt, (invoke) => {
                const provider = this.resolveInvokeProvider(invoke);
                if (!this.isForeignProvider(provider)) {
                    return;
                }

                const invokeBaseName = getValueName((invoke as { getBase?: () => ValueLike }).getBase?.());
                if (this.isConstructorInvoke(invoke) && freshAliases.has(invokeBaseName)) {
                    return;
                }

                if (invokeBaseName === targetBase) {
                    terminalInvokeCount++;
                    return;
                }

                return false;
            });
            if (!allAccepted) {
                return false;
            }
        }

        return terminalInvokeCount <= 1;
    }

    private findDominantProvider(providerAccessCount: Map<string, number>): string {
        let dominantProvider = "";
        let dominantCount = 0;

        for (const [provider, count] of providerAccessCount) {
            if (count > dominantCount) {
                dominantProvider = provider;
                dominantCount = count;
            }
        }

        return dominantProvider;
    }

    private forEachUniqueInvoke(stmt: Stmt, visitor: (invoke: InvokeLike) => boolean | void): boolean {
        const direct = CheckerUtils.getInvokeExprFromStmt(stmt);
        const exprs = typeof stmt.getExprs === "function" ? (stmt.getExprs() ?? []) : [];
        let seenKeys: Set<string> | null = null;

        if (direct) {
            if (exprs.length > 0) {
                seenKeys = new Set<string>([getInvokeText(direct as InvokeLike)]);
            }
            if (visitor(direct as InvokeLike) === false) {
                return false;
            }
        }

        for (const expr of exprs) {
            const exprObj = expr as { getInvokeExpr?: () => unknown } | null;
            if (!exprObj || typeof exprObj.getInvokeExpr !== "function") {
                continue;
            }
            const invoke = exprObj.getInvokeExpr() as InvokeLike | null | undefined;
            if (!invoke) {
                continue;
            }
            const key = getInvokeText(invoke);
            if (seenKeys === null) {
                seenKeys = new Set<string>();
            }
            if (seenKeys.has(key)) {
                continue;
            }
            seenKeys.add(key);
            if (visitor(invoke) === false) {
                return false;
            }
        }

        return true;
    }

    private classifyFieldAccess(stmt: Stmt): FieldAccessResult {
        if (typeof stmt.getFieldRef !== "function") {
            return { kind: "ignored" };
        }

        const fieldRef = stmt.getFieldRef() as FieldRefLike;
        if (!fieldRef) {
            return { kind: "ignored" };
        }

        const base = typeof fieldRef.getBase === "function" ? fieldRef.getBase() : null;
        const baseName = getValueName(base);
        const fieldName = typeof fieldRef.getFieldName === "function" ? fieldRef.getFieldName() : "";

        if (baseName === "this") {
            const fieldType = this.fieldTypeMap.get(fieldName) ?? "";
            if (fieldType && fieldType !== this.selfClass && !this.isIgnoredClass(fieldType)) {
                return { kind: "ignored" };
            }
            return { kind: "local" };
        }

        const provider = this.resolveProviderFromValue(base);
        if (!this.isForeignProvider(provider)) {
            return { kind: "ignored" };
        }

        return { kind: "foreign", provider, member: fieldName };
    }

    /** Access through a foreign domain object's array property still depends on that object. */
    private classifyOwnedArrayAccess(stmt: Stmt): FieldAccessResult | undefined {
        const field = stmt.getFieldRef?.();
        const arrayLength = field instanceof ArkInstanceFieldRef && field.getFieldName() === "length"
            && isArrayProvider(this.resolveProviderFromValue(field.getBase()));
        const base = stmt.getArrayRef?.()?.getBase() ?? (arrayLength ? field.getBase() : undefined);
        const origin = base?.getDeclaringStmt() as AssignStmtLike | undefined;
        const property = origin?.getRightOp?.();
        if (!(property instanceof ArkInstanceFieldRef) || !origin) {
            return undefined;
        }
        const declaring = property.getFieldSignature().getDeclaringSignature();
        const originProject = declaring instanceof ClassSignature ? declaring.getDeclaringFileSignature().getProjectName() : "";
        // SDK events and framework records expose arrays for their consumers.
        // Additional evidence from these accesses cannot justify moving behavior into the SDK.
        if (["ohosSdk", "hmsSdk", "built-in"].includes(originProject)) {
            return undefined;
        }
        const owner = this.classifyFieldAccess(origin);
        return owner.kind === "foreign" && !isNonMovableFeatureEnvyTarget(owner.provider) ? owner : undefined;
    }

    private getMappedTargetBase(stmt: Stmt | undefined, expectedValueName: string): string {
        const assignStmt = stmt as AssignStmtLike | undefined;
        if (!assignStmt || !expectedValueName || typeof assignStmt.getDef !== "function" || typeof assignStmt.getRightOp !== "function") {
            return "";
        }

        const def = assignStmt.getDef() as FieldRefLike;
        if (!def || typeof def.getBase !== "function" || typeof def.getFieldName !== "function") {
            return "";
        }

        const baseName = getValueName(def.getBase?.());
        if (!baseName || baseName === "this") {
            return "";
        }

        const rightOpName = getValueName(assignStmt.getRightOp() as ValueLike);
        if (rightOpName !== expectedValueName) {
            return "";
        }

        return baseName;
    }

    private isLocalFieldWrite(stmt: Stmt): boolean {
        if (typeof stmt.getDef !== "function") {
            return false;
        }

        const def = stmt.getDef() as FieldRefLike;
        if (!def || typeof def.getBase !== "function" || typeof def.getFieldName !== "function") {
            return false;
        }

        return getValueName(def.getBase()) === "this" && this.fieldTypeMap.has(def.getFieldName());
    }

    private collectFreshLocalAliases(stmts: Stmt[], targetBase: string): Set<string> {
        const aliases = new Set<string>([targetBase]);
        let changed = true;

        while (changed) {
            changed = false;

            for (const stmt of stmts) {
                const assignStmt = stmt as AssignStmtLike;
                if (typeof assignStmt.getDef !== "function" || typeof assignStmt.getRightOp !== "function") {
                    continue;
                }

                const defName = getValueName(assignStmt.getDef() as ValueLike);
                if (!defName || !aliases.has(defName)) {
                    continue;
                }

                const rightName = getValueName(assignStmt.getRightOp() as ValueLike);
                if (rightName && !aliases.has(rightName)) {
                    aliases.add(rightName);
                    changed = true;
                }
            }
        }

        const freshAliases = new Set<string>();
        for (const stmt of stmts) {
            const defName = getValueName((stmt as AssignStmtLike).getDef?.() as ValueLike);
            if (!defName || !aliases.has(defName)) {
                continue;
            }

            const stmtText = stmt.toString?.() ?? "";
            if (stmtText.includes("= new ")) {
                freshAliases.add(defName);
            }
        }

        return freshAliases;
    }

    private isConstructorInvoke(invoke: InvokeLike): boolean {
        return getInvokeText(invoke).includes(".constructor()>");
    }

    private resolveInvokeProvider(invoke: InvokeLike): string {
        const methodSign = invoke.getMethodSignature();
        const signatureProvider = methodSign?.getDeclaringClassSignature?.().getClassName?.() ?? "";
        if (signatureProvider && signatureProvider !== "%unk" && !this.isIgnoredClass(signatureProvider)) {
            return signatureProvider;
        }

        const invokeObj = invoke as { getBase?: () => ValueLike };
        if (typeof invokeObj.getBase !== "function") {
            return "";
        }

        return this.resolveProviderFromValue(invokeObj.getBase());
    }

    private resolveProviderFromValue(
        value: ValueLike,
        seenValues: Set<unknown> = new Set()
    ): string {
        if (!value || seenValues.has(value)) {
            return "";
        }
        seenValues.add(value);

        const valueName = getValueName(value);
        if (valueName === "this") {
            return this.selfClass;
        }

        const typeClassName = getClassNameFromType(value.getType?.() as TypeLike);
        if (typeClassName && typeClassName !== "unknown") {
            return typeClassName;
        }

        const declaringStmt = value.getDeclaringStmt?.() ?? null;
        if (!declaringStmt || typeof declaringStmt.getFieldRef !== "function") {
            return "";
        }

        const fieldRef = declaringStmt.getFieldRef() as FieldRefLike;
        if (!fieldRef) {
            return "";
        }

        const fieldBase = typeof fieldRef.getBase === "function" ? fieldRef.getBase() : null;
        const fieldBaseName = getValueName(fieldBase);
        const fieldName = typeof fieldRef.getFieldName === "function" ? fieldRef.getFieldName() : "";
        if (fieldBaseName === "this") {
            return this.fieldTypeMap.get(fieldName) ?? "";
        }

        return this.resolveProviderFromValue(fieldBase, seenValues);
    }

    private isForeignProvider(provider: string): boolean {
        return provider !== "" && provider !== this.selfClass && !this.isIgnoredClass(provider);
    }

    private isIgnoredClass(className: string): boolean {
        return isIgnoredClassName(className, this.ignoredClasses);
    }
}
