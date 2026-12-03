export type ChannelName = "whatsapp" | "telegram";
export type ChannelBridgeFrame =
    | { type: "channel-connected"; payload: { channel: ChannelName; remoteIdentity: string } }
    | { type: "channel-disconnected"; payload: { channel: ChannelName } }
    | { type: "channel-event"; payload: { channel: ChannelName; providerEventId: string; contactRef?: string } };

type Sender = (frame: ChannelBridgeFrame) => boolean;
let sender: Sender | undefined;
const identities = new Map<ChannelName, string>();

export function configureChannelBridgeSender(next?: Sender): void {
    sender = next;
    if (!sender) return;
    for (const [channel, remoteIdentity] of identities) {
        sender({ type: "channel-connected", payload: { channel, remoteIdentity } });
    }
}

export function channelBridgeConnected(channel: ChannelName, remoteIdentity: string | undefined): void {
    if (!remoteIdentity) return;
    identities.set(channel, remoteIdentity);
    sender?.({ type: "channel-connected", payload: { channel, remoteIdentity } });
}

export function channelBridgeDisconnected(channel: ChannelName): void {
    identities.delete(channel);
    sender?.({ type: "channel-disconnected", payload: { channel } });
}

export function reportChannelEvent(channel: ChannelName, providerEventId: string | undefined, contactRef?: string): boolean {
    if (!sender || !identities.has(channel) || !providerEventId) return false;
    return sender({
        type: "channel-event",
        payload: { channel, providerEventId, ...(contactRef ? { contactRef } : {}) },
    });
}
