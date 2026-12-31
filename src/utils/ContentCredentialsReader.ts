import {NulChar} from "./NulChar";

export interface ContentCredentialAction {
    action: string;
    when: string | null;
    softwareAgent: string | null;
    digitalSourceType: string | null;
    parameters: Record<string, string>;
}

export interface ContentCredentialIngredient {
    relationship: string | null;
    title: string | null;
    format: string | null;
    manifest: string | null;
}

export interface ContentCredentialManifest {
    label: string;
    generator: string | null;
    actions: ContentCredentialAction[];
    ingredients: ContentCredentialIngredient[];
}

class MalformedContentError extends Error {
}

class ElementBudgetExceededError extends Error {
}

interface CborBudget {
    remaining: number;
}

interface JumbfBox {
    type: string;
    contentStart: number;
    contentEnd: number;
    nextOffset: number;
}

interface JumbfDescription {
    label: string;
    nextOffset: number;
}

interface LocatedJumbf {
    box: JumbfBox;
    contentStart: number;
}

const MAX_SAFE_BIGINT: bigint = BigInt(Number.MAX_SAFE_INTEGER);
const MAXIMUM_CBOR_DEPTH: number = 32;

function consumeElement(budget: CborBudget): void {
    if (budget.remaining <= 0) {
        throw new ElementBudgetExceededError();
    }
    budget.remaining--;
}

class CborDecoder {
    private readonly buffer: Buffer;
    private offset: number;
    private readonly end: number;
    private readonly budget: CborBudget;

    public constructor(buffer: Buffer, start: number, end: number, budget: CborBudget) {
        this.buffer = buffer;
        this.offset = start;
        this.end = end;
        this.budget = budget;
    }

    public decodeRoot(): unknown {
        return this.decodeValue(0);
    }

    private decodeValue(depth: number): unknown {
        if (depth > MAXIMUM_CBOR_DEPTH) {
            throw new MalformedContentError();
        }
        if (this.offset >= this.end) {
            throw new MalformedContentError();
        }
        consumeElement(this.budget);

        const initial: number = this.buffer[this.offset];
        this.offset++;
        const major: number = initial >> 5;
        const additional: number = initial & 0x1f;

        if (major === 0) {
            return this.readArgument(additional);
        }
        if (major === 1) {
            const argument: number = this.readArgument(additional);
            const value: number = -1 - argument;
            if (!Number.isSafeInteger(value)) {
                throw new MalformedContentError();
            }
            return value;
        }
        if (major === 2) {
            return this.readByteString(additional);
        }
        if (major === 3) {
            return this.readTextString(additional);
        }
        if (major === 4) {
            return this.readArray(additional, depth);
        }
        if (major === 5) {
            return this.readMap(additional, depth);
        }
        if (major === 6) {
            this.readArgument(additional);
            return this.decodeValue(depth + 1);
        }
        return this.readSimple(additional);
    }

    private readArgument(additional: number): number {
        if (additional < 24) {
            return additional;
        }
        if (additional === 24) {
            this.ensureAvailable(1);
            const value: number = this.buffer[this.offset];
            this.offset++;
            return value;
        }
        if (additional === 25) {
            this.ensureAvailable(2);
            const value: number = this.buffer.readUInt16BE(this.offset);
            this.offset += 2;
            return value;
        }
        if (additional === 26) {
            this.ensureAvailable(4);
            const value: number = this.buffer.readUInt32BE(this.offset);
            this.offset += 4;
            return value;
        }
        if (additional === 27) {
            this.ensureAvailable(8);
            const value: bigint = this.buffer.readBigUInt64BE(this.offset);
            this.offset += 8;
            if (value > MAX_SAFE_BIGINT) {
                throw new MalformedContentError();
            }
            return Number(value);
        }
        throw new MalformedContentError();
    }

    private readByteString(additional: number): Buffer {
        if (additional === 31) {
            const chunks: Buffer[] = [];
            while (true) {
                if (this.offset >= this.end) {
                    throw new MalformedContentError();
                }
                if (this.buffer[this.offset] === 0xff) {
                    this.offset++;
                    break;
                }
                chunks.push(this.readChunk(2));
            }
            return Buffer.concat(chunks);
        }
        const length: number = this.readArgument(additional);
        this.ensureAvailable(length);
        const start: number = this.offset;
        this.offset += length;
        return this.buffer.subarray(start, this.offset);
    }

    private readTextString(additional: number): string {
        if (additional === 31) {
            const chunks: Buffer[] = [];
            while (true) {
                if (this.offset >= this.end) {
                    throw new MalformedContentError();
                }
                if (this.buffer[this.offset] === 0xff) {
                    this.offset++;
                    break;
                }
                chunks.push(this.readChunk(3));
            }
            return Buffer.concat(chunks).toString('utf8');
        }
        const length: number = this.readArgument(additional);
        this.ensureAvailable(length);
        const start: number = this.offset;
        this.offset += length;
        return this.buffer.toString('utf8', start, this.offset);
    }

    private readChunk(major: number): Buffer {
        consumeElement(this.budget);
        if (this.offset >= this.end) {
            throw new MalformedContentError();
        }
        const initial: number = this.buffer[this.offset];
        this.offset++;
        if (initial >> 5 !== major) {
            throw new MalformedContentError();
        }
        const additional: number = initial & 0x1f;
        if (additional === 31) {
            throw new MalformedContentError();
        }
        const length: number = this.readArgument(additional);
        this.ensureAvailable(length);
        const start: number = this.offset;
        this.offset += length;
        return this.buffer.subarray(start, this.offset);
    }

    private readArray(additional: number, depth: number): unknown[] {
        const items: unknown[] = [];
        if (additional === 31) {
            while (true) {
                if (this.offset >= this.end) {
                    throw new MalformedContentError();
                }
                if (this.buffer[this.offset] === 0xff) {
                    this.offset++;
                    break;
                }
                items.push(this.decodeValue(depth + 1));
            }
            return items;
        }
        const length: number = this.readArgument(additional);
        this.ensureAvailable(length);
        for (let index: number = 0; index < length; index++) {
            items.push(this.decodeValue(depth + 1));
        }
        return items;
    }

    private readMap(additional: number, depth: number): Map<unknown, unknown> {
        const result: Map<unknown, unknown> = new Map<unknown, unknown>();
        if (additional === 31) {
            while (true) {
                if (this.offset >= this.end) {
                    throw new MalformedContentError();
                }
                if (this.buffer[this.offset] === 0xff) {
                    this.offset++;
                    break;
                }
                const key: unknown = this.decodeValue(depth + 1);
                const value: unknown = this.decodeValue(depth + 1);
                result.set(key, value);
            }
            return result;
        }
        const length: number = this.readArgument(additional);
        if (length > Math.floor((this.end - this.offset) / 2)) {
            throw new MalformedContentError();
        }
        for (let index: number = 0; index < length; index++) {
            const key: unknown = this.decodeValue(depth + 1);
            const value: unknown = this.decodeValue(depth + 1);
            result.set(key, value);
        }
        return result;
    }

    private readSimple(additional: number): unknown {
        if (additional === 20) {
            return false;
        }
        if (additional === 21) {
            return true;
        }
        if (additional === 22) {
            return null;
        }
        if (additional === 23) {
            return undefined;
        }
        if (additional === 24) {
            this.ensureAvailable(1);
            const value: number = this.buffer[this.offset];
            this.offset++;
            return value;
        }
        if (additional === 25) {
            this.ensureAvailable(2);
            const value: number = this.buffer.readUInt16BE(this.offset);
            this.offset += 2;
            return this.decodeHalf(value);
        }
        if (additional === 26) {
            this.ensureAvailable(4);
            const value: number = this.buffer.readFloatBE(this.offset);
            this.offset += 4;
            return value;
        }
        if (additional === 27) {
            this.ensureAvailable(8);
            const value: number = this.buffer.readDoubleBE(this.offset);
            this.offset += 8;
            return value;
        }
        if (additional < 20) {
            return additional;
        }
        throw new MalformedContentError();
    }

    private decodeHalf(bits: number): number {
        const sign: number = (bits & 0x8000) !== 0 ? -1 : 1;
        const exponent: number = (bits >> 10) & 0x1f;
        const fraction: number = bits & 0x03ff;
        if (exponent === 0) {
            return sign * 2 ** -14 * (fraction / 1024);
        }
        if (exponent === 31) {
            return fraction === 0 ? sign * Infinity : Number.NaN;
        }
        return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
    }

    private ensureAvailable(length: number): void {
        if (length < 0 || length > this.end - this.offset) {
            throw new MalformedContentError();
        }
    }
}

export class ContentCredentialsReader {

    private static readonly MAXIMUM_MANIFESTS: number = 64;
    private static readonly MAXIMUM_CBOR_ELEMENTS: number = 100000;
    private static readonly MAXIMUM_ACTIONS: number = 128;
    private static readonly MAXIMUM_INGREDIENTS: number = 64;
    private static readonly MAXIMUM_PARAMETERS: number = 16;
    private static readonly MAXIMUM_TEXT_LENGTH: number = 300;
    private static readonly MAXIMUM_RESULT_BYTES: number = 65536;
    private static readonly MANIFEST_URL_PREFIX: string = 'self#jumbf=/c2pa/';
    private static readonly ACTION_LABELS: Set<string> = new Set<string>(['c2pa.actions', 'c2pa.actions.v2']);
    private static readonly INGREDIENT_LABEL: RegExp = /^c2pa\.ingredient(\.v\d+)?$/;

    public static manifests(store: Buffer): ContentCredentialManifest[] {
        try {
            const budget: CborBudget = {remaining: ContentCredentialsReader.MAXIMUM_CBOR_ELEMENTS};
            const storeBox: LocatedJumbf | null = ContentCredentialsReader.findStoreBox(store, budget);
            if (storeBox === null) {
                return [];
            }
            const manifestBoxes: JumbfBox[] = ContentCredentialsReader.findManifestBoxes(store, storeBox, budget);
            const selected: JumbfBox[] = manifestBoxes.slice(-ContentCredentialsReader.MAXIMUM_MANIFESTS);
            if (selected.length === 0) {
                return [];
            }
            const parsed: ContentCredentialManifest[] = [];
            for (let index: number = 0; index < selected.length; index++) {
                const manifestBox: JumbfBox = selected[index];
                const isActive: boolean = index === selected.length - 1;
                try {
                    parsed.push(ContentCredentialsReader.readManifest(store, manifestBox, budget));
                } catch (error: unknown) {
                    if (error instanceof ElementBudgetExceededError) {
                        throw error;
                    }
                    if (isActive) {
                        return [];
                    }
                }
            }
            if (parsed.length === 0) {
                return [];
            }
            const cleaned: ContentCredentialManifest[] = NulChar.strip(parsed);
            return ContentCredentialsReader.fitResult(cleaned);
        } catch {
            return [];
        }
    }

    private static findStoreBox(buffer: Buffer, budget: CborBudget): LocatedJumbf | null {
        let offset: number = 0;
        while (offset < buffer.length) {
            const box: JumbfBox = ContentCredentialsReader.readBox(buffer, offset, buffer.length, budget);
            offset = box.nextOffset;
            if (box.type !== 'jumb') {
                continue;
            }
            let description: JumbfDescription;
            try {
                description = ContentCredentialsReader.readJumd(buffer, box, budget);
            } catch (error: unknown) {
                if (error instanceof ElementBudgetExceededError) {
                    throw error;
                }
                continue;
            }
            if (description.label === 'c2pa') {
                return {box, contentStart: description.nextOffset};
            }
        }
        return null;
    }

    private static findManifestBoxes(buffer: Buffer, store: LocatedJumbf, budget: CborBudget): JumbfBox[] {
        const boxes: JumbfBox[] = ContentCredentialsReader.readBoxes(
            buffer,
            store.contentStart,
            store.box.contentEnd,
            budget,
        );
        return boxes.filter((box: JumbfBox): boolean => box.type === 'jumb');
    }

    private static readManifest(
        buffer: Buffer,
        manifestBox: JumbfBox,
        budget: CborBudget,
    ): ContentCredentialManifest {
        const description: JumbfDescription = ContentCredentialsReader.readJumd(buffer, manifestBox, budget);
        const label: string = ContentCredentialsReader.truncateText(description.label);
        let generator: string | null = null;
        const actions: ContentCredentialAction[] = [];
        const ingredients: ContentCredentialIngredient[] = [];
        const children: JumbfBox[] = ContentCredentialsReader.readBoxes(
            buffer,
            description.nextOffset,
            manifestBox.contentEnd,
            budget,
        );

        for (const child of children) {
            if (child.type !== 'jumb') {
                continue;
            }
            let childDescription: JumbfDescription;
            try {
                childDescription = ContentCredentialsReader.readJumd(buffer, child, budget);
            } catch (error: unknown) {
                if (error instanceof ElementBudgetExceededError) {
                    throw error;
                }
                continue;
            }
            if (childDescription.label === 'c2pa.assertions') {
                ContentCredentialsReader.readAssertions(buffer, child, childDescription, budget, actions, ingredients);
            } else if (childDescription.label === 'c2pa.claim' || childDescription.label === 'c2pa.claim.v2') {
                const claim: unknown = ContentCredentialsReader.readClaim(buffer, child, childDescription, budget);
                if (claim !== undefined) {
                    const claimGenerator: string | null = ContentCredentialsReader.readGenerator(claim);
                    if (claimGenerator !== null) {
                        generator = claimGenerator;
                    }
                }
            }
        }

        return {label, generator, actions, ingredients};
    }

    private static readAssertions(
        buffer: Buffer,
        containerBox: JumbfBox,
        description: JumbfDescription,
        budget: CborBudget,
        actions: ContentCredentialAction[],
        ingredients: ContentCredentialIngredient[],
    ): void {
        let boxes: JumbfBox[];
        try {
            boxes = ContentCredentialsReader.readBoxes(
                buffer,
                description.nextOffset,
                containerBox.contentEnd,
                budget,
            );
        } catch (error: unknown) {
            if (error instanceof ElementBudgetExceededError) {
                throw error;
            }
            return;
        }

        for (const assertionBox of boxes) {
            if (assertionBox.type !== 'jumb') {
                continue;
            }
            let assertionDescription: JumbfDescription;
            try {
                assertionDescription = ContentCredentialsReader.readJumd(buffer, assertionBox, budget);
            } catch (error: unknown) {
                if (error instanceof ElementBudgetExceededError) {
                    throw error;
                }
                continue;
            }
            const baseLabel: string = assertionDescription.label.replace(/__\d+$/, '');
            const kind: 'actions' | 'ingredients' | null = ContentCredentialsReader.ACTION_LABELS.has(baseLabel)
                ? 'actions'
                : ContentCredentialsReader.INGREDIENT_LABEL.test(baseLabel) ? 'ingredients' : null;
            if (kind === null) {
                continue;
            }
            let cborBox: JumbfBox | null;
            try {
                cborBox = ContentCredentialsReader.findCborBox(
                    buffer,
                    assertionDescription.nextOffset,
                    assertionBox.contentEnd,
                    budget,
                );
            } catch (error: unknown) {
                if (error instanceof ElementBudgetExceededError) {
                    throw error;
                }
                ContentCredentialsReader.noteUnreadableAssertion(kind, ingredients);
                continue;
            }
            if (cborBox === null) {
                ContentCredentialsReader.noteUnreadableAssertion(kind, ingredients);
                continue;
            }
            let value: unknown;
            try {
                const decoder: CborDecoder = new CborDecoder(
                    buffer,
                    cborBox.contentStart,
                    cborBox.contentEnd,
                    budget,
                );
                value = decoder.decodeRoot();
            } catch (error: unknown) {
                if (error instanceof ElementBudgetExceededError) {
                    throw error;
                }
                ContentCredentialsReader.noteUnreadableAssertion(kind, ingredients);
                continue;
            }
            if (kind === 'actions') {
                ContentCredentialsReader.appendActions(value, actions);
            } else {
                ContentCredentialsReader.appendIngredients(value, ingredients);
            }
        }
    }

    private static readClaim(
        buffer: Buffer,
        box: JumbfBox,
        description: JumbfDescription,
        budget: CborBudget,
    ): unknown {
        try {
            const cborBox: JumbfBox | null = ContentCredentialsReader.findCborBox(
                buffer,
                description.nextOffset,
                box.contentEnd,
                budget,
            );
            if (cborBox === null) {
                return undefined;
            }
            const decoder: CborDecoder = new CborDecoder(
                buffer,
                cborBox.contentStart,
                cborBox.contentEnd,
                budget,
            );
            return decoder.decodeRoot();
        } catch (error: unknown) {
            if (error instanceof ElementBudgetExceededError) {
                throw error;
            }
            return undefined;
        }
    }

    private static findCborBox(buffer: Buffer, start: number, end: number, budget: CborBudget): JumbfBox | null {
        const boxes: JumbfBox[] = ContentCredentialsReader.readBoxes(buffer, start, end, budget);
        for (const box of boxes) {
            if (box.type === 'cbor') {
                return box;
            }
        }
        return null;
    }

    private static appendActions(value: unknown, actions: ContentCredentialAction[]): void {
        const root: Map<unknown, unknown> | null = ContentCredentialsReader.asMap(value);
        if (root === null) {
            return;
        }
        const list: unknown = root.get('actions');
        if (!Array.isArray(list)) {
            return;
        }
        for (const item of list) {
            if (actions.length >= ContentCredentialsReader.MAXIMUM_ACTIONS) {
                break;
            }
            const map: Map<unknown, unknown> | null = ContentCredentialsReader.asMap(item);
            if (map === null) {
                continue;
            }
            const actionText: string | null = ContentCredentialsReader.textField(map, 'action');
            actions.push({
                action: actionText ?? '',
                when: ContentCredentialsReader.textField(map, 'when'),
                softwareAgent: ContentCredentialsReader.readSoftwareAgent(map.get('softwareAgent')),
                digitalSourceType: ContentCredentialsReader.textField(map, 'digitalSourceType'),
                parameters: ContentCredentialsReader.readParameters(map.get('parameters')),
            });
        }
    }

    private static appendIngredients(value: unknown, ingredients: ContentCredentialIngredient[]): void {
        const map: Map<unknown, unknown> | null = ContentCredentialsReader.asMap(value);
        if (map === null) {
            ContentCredentialsReader.addIngredient(ingredients, ContentCredentialsReader.unknownIngredient());
            return;
        }
        ContentCredentialsReader.addIngredient(ingredients, ContentCredentialsReader.readIngredient(map));
    }

    private static noteUnreadableAssertion(
        kind: 'actions' | 'ingredients',
        ingredients: ContentCredentialIngredient[],
    ): void {
        if (kind === 'ingredients') {
            ContentCredentialsReader.addIngredient(ingredients, ContentCredentialsReader.unknownIngredient());
        }
    }

    private static addIngredient(
        ingredients: ContentCredentialIngredient[],
        ingredient: ContentCredentialIngredient,
    ): void {
        if (ingredients.length < ContentCredentialsReader.MAXIMUM_INGREDIENTS) {
            ingredients.push(ingredient);
            return;
        }
        ingredients[ContentCredentialsReader.MAXIMUM_INGREDIENTS - 1] = ContentCredentialsReader.unknownIngredient();
    }

    private static unknownIngredient(): ContentCredentialIngredient {
        return {relationship: null, title: null, format: null, manifest: null};
    }

    private static readIngredient(map: Map<unknown, unknown>): ContentCredentialIngredient {
        return {
            relationship: ContentCredentialsReader.textField(map, 'relationship'),
            title: ContentCredentialsReader.textField(map, 'dc:title'),
            format: ContentCredentialsReader.textField(map, 'dc:format'),
            manifest: ContentCredentialsReader.readManifestReference(map),
        };
    }

    private static readManifestReference(map: Map<unknown, unknown>): string | null {
        const active: string | null = ContentCredentialsReader.urlFromValue(map.get('activeManifest'));
        if (active !== null) {
            return ContentCredentialsReader.manifestLabelFromUrl(active);
        }
        const older: string | null = ContentCredentialsReader.urlFromValue(map.get('c2pa_manifest'));
        return ContentCredentialsReader.manifestLabelFromUrl(older);
    }

    private static urlFromValue(value: unknown): string | null {
        if (typeof value === 'string') {
            return value;
        }
        const map: Map<unknown, unknown> | null = ContentCredentialsReader.asMap(value);
        if (map === null) {
            return null;
        }
        const url: unknown = map.get('url');
        return typeof url === 'string' ? url : null;
    }

    private static manifestLabelFromUrl(url: string | null): string | null {
        if (url === null || !url.startsWith(ContentCredentialsReader.MANIFEST_URL_PREFIX)) {
            return null;
        }
        const rest: string = url.slice(ContentCredentialsReader.MANIFEST_URL_PREFIX.length);
        const slash: number = rest.indexOf('/');
        const label: string = slash === -1 ? rest : rest.slice(0, slash);
        return label === '' ? null : ContentCredentialsReader.truncateText(label);
    }

    private static readSoftwareAgent(value: unknown): string | null {
        if (typeof value === 'string') {
            return ContentCredentialsReader.truncateText(value);
        }
        const map: Map<unknown, unknown> | null = ContentCredentialsReader.asMap(value);
        return map === null ? null : ContentCredentialsReader.textField(map, 'name');
    }

    private static readParameters(value: unknown): Record<string, string> {
        const parameters: Record<string, string> = {};
        const map: Map<unknown, unknown> | null = ContentCredentialsReader.asMap(value);
        if (map === null) {
            return parameters;
        }
        let count: number = 0;
        for (const [key, item] of map) {
            if (count >= ContentCredentialsReader.MAXIMUM_PARAMETERS) {
                break;
            }
            if (typeof key !== 'string' || typeof item !== 'string') {
                continue;
            }
            const truncatedKey: string = ContentCredentialsReader.truncateText(key);
            if (truncatedKey === '__proto__') {
                continue;
            }
            parameters[truncatedKey] = ContentCredentialsReader.truncateText(item);
            count++;
        }
        return parameters;
    }

    private static readGenerator(value: unknown): string | null {
        const map: Map<unknown, unknown> | null = ContentCredentialsReader.asMap(value);
        if (map === null) {
            return null;
        }
        const info: unknown = map.get('claim_generator_info');
        if (info !== undefined) {
            let infoMap: Map<unknown, unknown> | null = ContentCredentialsReader.asMap(info);
            if (infoMap === null && Array.isArray(info) && info.length > 0) {
                infoMap = ContentCredentialsReader.asMap(info[0]);
            }
            if (infoMap !== null) {
                const name: string | null = ContentCredentialsReader.textField(infoMap, 'name');
                if (name !== null) {
                    return name;
                }
            }
        }
        return ContentCredentialsReader.textField(map, 'claim_generator');
    }

    private static textField(map: Map<unknown, unknown>, key: string): string | null {
        const value: unknown = map.get(key);
        return typeof value === 'string' ? ContentCredentialsReader.truncateText(value) : null;
    }

    private static asMap(value: unknown): Map<unknown, unknown> | null {
        return value instanceof Map ? value as Map<unknown, unknown> : null;
    }

    private static truncateText(value: string): string {
        if (value.length <= ContentCredentialsReader.MAXIMUM_TEXT_LENGTH) {
            return value;
        }
        const cut: string = value.slice(0, ContentCredentialsReader.MAXIMUM_TEXT_LENGTH);
        const lastCodeUnit: number = cut.charCodeAt(cut.length - 1);
        if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
            return cut.slice(0, -1);
        }
        return cut;
    }

    private static fitResult(manifests: ContentCredentialManifest[]): ContentCredentialManifest[] {
        if (manifests.length === 0) {
            return manifests;
        }
        const sizes: number[] = manifests.map((manifest: ContentCredentialManifest): number =>
            Buffer.byteLength(JSON.stringify(manifest), 'utf8'));
        let total: number = 2
            + sizes.reduce((sum: number, size: number): number => sum + size, 0)
            + (manifests.length - 1);
        let first: number = 0;
        while (manifests.length - first > 1 && total > ContentCredentialsReader.MAXIMUM_RESULT_BYTES) {
            total -= sizes[first] + 1;
            first++;
        }
        const remaining: ContentCredentialManifest[] = manifests.slice(first);
        if (remaining.length === 1 && total > ContentCredentialsReader.MAXIMUM_RESULT_BYTES) {
            ContentCredentialsReader.trimActiveManifest(remaining[0], total);
        }
        return remaining;
    }

    private static trimActiveManifest(manifest: ContentCredentialManifest, manifestSize: number): void {
        const maximumManifestBytes: number = ContentCredentialsReader.MAXIMUM_RESULT_BYTES - 2;
        if (manifestSize <= maximumManifestBytes) {
            return;
        }
        const actionSizes: number[] = manifest.actions.map((action: ContentCredentialAction): number =>
            Buffer.byteLength(JSON.stringify(action), 'utf8'));
        let actionStart: number = 0;
        while (manifestSize > maximumManifestBytes && actionStart < manifest.actions.length) {
            const removedSize: number = actionSizes[actionStart];
            actionStart++;
            const remainingActions: number = manifest.actions.length - actionStart;
            manifestSize -= removedSize + (remainingActions > 0 ? 1 : 0);
        }
        if (actionStart > 0) {
            manifest.actions = manifest.actions.slice(actionStart);
        }
        if (manifestSize <= maximumManifestBytes) {
            return;
        }
        const ingredientSizes: number[] = manifest.ingredients.map(
            (ingredient: ContentCredentialIngredient): number => Buffer.byteLength(JSON.stringify(ingredient), 'utf8'),
        );
        let ingredientEnd: number = manifest.ingredients.length;
        while (manifestSize > maximumManifestBytes && ingredientEnd > 0) {
            const removedSize: number = ingredientSizes[ingredientEnd - 1];
            ingredientEnd--;
            manifestSize -= removedSize + (ingredientEnd > 0 ? 1 : 0);
        }
        if (ingredientEnd < manifest.ingredients.length) {
            manifest.ingredients = manifest.ingredients.slice(0, ingredientEnd);
        }
    }

    private static readBoxes(buffer: Buffer, start: number, end: number, budget: CborBudget): JumbfBox[] {
        const boxes: JumbfBox[] = [];
        let offset: number = start;
        while (offset < end) {
            const box: JumbfBox = ContentCredentialsReader.readBox(buffer, offset, end, budget);
            boxes.push(box);
            offset = box.nextOffset;
        }
        return boxes;
    }

    private static readBox(buffer: Buffer, offset: number, end: number, budget: CborBudget): JumbfBox {
        consumeElement(budget);
        if (end - offset < 8) {
            throw new MalformedContentError();
        }
        const size32: number = buffer.readUInt32BE(offset);
        const type: string = buffer.toString('latin1', offset + 4, offset + 8);
        let headerLength: number = 8;
        let totalLength: number;
        if (size32 === 0) {
            totalLength = end - offset;
        } else if (size32 === 1) {
            if (end - offset < 16) {
                throw new MalformedContentError();
            }
            headerLength = 16;
            const large: bigint = buffer.readBigUInt64BE(offset + 8);
            if (large > MAX_SAFE_BIGINT) {
                throw new MalformedContentError();
            }
            totalLength = Number(large);
        } else {
            totalLength = size32;
        }
        if (totalLength < headerLength || totalLength > end - offset) {
            throw new MalformedContentError();
        }
        const contentStart: number = offset + headerLength;
        const contentEnd: number = offset + totalLength;
        return {type, contentStart, contentEnd, nextOffset: contentEnd};
    }

    private static readJumd(buffer: Buffer, box: JumbfBox, budget: CborBudget): JumbfDescription {
        const descriptionBox: JumbfBox = ContentCredentialsReader.readBox(
            buffer,
            box.contentStart,
            box.contentEnd,
            budget,
        );
        if (descriptionBox.type !== 'jumd') {
            throw new MalformedContentError();
        }
        const payloadStart: number = descriptionBox.contentStart;
        const payloadEnd: number = descriptionBox.contentEnd;
        if (payloadEnd - payloadStart < 17) {
            throw new MalformedContentError();
        }
        const flags: number = buffer[payloadStart + 16];
        let label: string = '';
        if ((flags & 0x02) !== 0) {
            const labelStart: number = payloadStart + 17;
            const relativeLabelEnd: number = buffer.subarray(labelStart, payloadEnd).indexOf(0);
            if (relativeLabelEnd === -1) {
                throw new MalformedContentError();
            }
            label = buffer.toString('utf8', labelStart, labelStart + relativeLabelEnd);
        }
        return {label, nextOffset: descriptionBox.nextOffset};
    }
}
