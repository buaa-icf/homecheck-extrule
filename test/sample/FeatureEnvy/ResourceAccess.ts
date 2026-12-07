class QueryHandle {
    first(): number { return 1; }
    next(): number { return 2; }
    close(): void {}
}

function openQuery(): Promise<QueryHandle> {
    return Promise.resolve(new QueryHandle());
}

export async function consumeQuery(): Promise<number> {
    const query = await openQuery();
    const first = query.first();
    const second = query.next();
    query.close();
    return first + second;
}

class Shipment {
    items: number[] = [1];
}

export function inspectShipmentItems(shipment: Shipment): number {
    return shipment.items.length + shipment.items[0];
}
