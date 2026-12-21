# <img src="https://github.com/predatorray/dandelion-mesh/blob/assets/Dandelion_40x40.png?raw=true" alt="Description of image" width="40" height="40"> Dandelion Mesh

[![License](https://img.shields.io/github/license/predatorray/dandelion-mesh)](LICENSE)
[![Build Status](https://img.shields.io/github/actions/workflow/status/predatorray/dandelion-mesh/ci.yml?branch=main)](https://github.com/predatorray/dandelion-mesh/actions)
[![codecov](https://codecov.io/github/predatorray/dandelion-mesh/graph/badge.svg?token=KqwNV13MD4)](https://codecov.io/github/predatorray/dandelion-mesh)
[![NPM Version](https://img.shields.io/npm/v/dandelion-mesh)](https://www.npmjs.com/package/dandelion-mesh)
[![Doc](https://img.shields.io/badge/doc-html-red)](https://www.predatorray.me/dandelion-mesh/)

Serverless mesh network for browsers using WebRTC.

***Connect***, ***Broadcast***, and ***Sync State*** without a central server.

## Overview

`dandelion-mesh` is a fault-tolerant P2P service mesh library for browser applications.

It combines:
- WebRTC data channels for transport,
- RSA hybrid encryption for private messaging,
- and the Raft consensus algorithm for leader election and ordered log replication

All without requiring a dedicated server.

## Usage

### Install

```bash
npm install dandelion-mesh
```

### Basic example

```ts
import { PeerJSTransport, DandelionMesh } from 'dandelion-mesh';

// Create a transport and mesh instance
const transport = new PeerJSTransport({ peerId: 'alice' });
const mesh = new DandelionMesh(transport, {
  bootstrapPeers: ['bob', 'charlie'],
});

// Listen for events
mesh.on('ready', (id) => {
  console.log('My peer ID:', id);
});

mesh.on('message', (msg) => {
  if (msg.type === 'public') {
    console.log(`[${msg.sender}]: ${JSON.stringify(msg.data)}`);
  }
  if (msg.type === 'private') {
    console.log(`[private from ${msg.sender}]: ${JSON.stringify(msg.data)}`);
  }
});

mesh.on('leaderChanged', (leaderId) => {
  console.log('Current leader:', leaderId);
});

mesh.on('peersChanged', (peers) => {
  console.log('Connected peers:', peers);
});

// Send messages
await mesh.sendPublic({ action: 'bet', amount: 100 });
await mesh.sendPrivate('bob', { cards: ['Ah', 'Kd'] });
```

### Using localStorage for durable sessions

```ts
import {
  PeerJSTransport,
  DandelionMesh,
  LocalStorageRaftLog,
} from 'dandelion-mesh';

const transport = new PeerJSTransport({ peerId: 'alice' });
const mesh = new DandelionMesh(transport, {
  bootstrapPeers: ['bob', 'charlie'],
  raftLog: new LocalStorageRaftLog('my-game-room'),
});

// Raft state (term, votedFor, log) persists across page refreshes,
// allowing a peer to rejoin and catch up from where it left off.
```

Web storage quotas are small (about 5 MB). If a write fails, the storage-backed logs keep working
in memory instead of throwing from inside the Raft node, and remove the stored entries so a reload
starts fresh and catches up from the leader. The term and vote are still persisted. Use the
`onStorageError` option (or the `degraded` getter) to find out:

```ts
const raftLog = new SessionStorageRaftLog('my-game-room', {
  onStorageError: (err) => console.warn('Raft log is now in memory only', err),
});
```

### Connection resiliency

`PeerJSTransport` automatically retries failed connection attempts with
exponential backoff and re-establishes established connections that drop
unexpectedly, so transient network failures do not partition the mesh.
The behaviour is configurable:

```ts
const transport = new PeerJSTransport({
  peerId: 'alice',
  connectionRetry: {
    maxRetries: 5,        // retry attempts per peer (0 disables retries)
    initialDelayMs: 1000, // first backoff delay; doubles per attempt
    maxDelayMs: 15000,    // backoff ceiling
    openTimeoutMs: 30000, // fail attempts that never open (0 disables)
    reconnectOnDrop: true // redial when an established connection drops
  },
});
```

### Large messages

PeerJS rejects JSON data-channel messages larger than ~16 KB, while Raft may batch many log
entries into a single AppendEntries message (for a lagging follower or a peer that joins late).
`PeerJSTransport` therefore splits any message whose JSON exceeds `chunkSize` characters (default
4000) into chunks and reassembles them on the receiving side. Smaller messages are sent unchanged.

```ts
const transport = new PeerJSTransport({ peerId: 'alice', chunkSize: 4000 });
```

When `bootstrapPeers` is set, the mesh also holds off Raft elections until
the first peer connection is established (or `bootstrapElectionTimeoutMs`,
default 30s, elapses). This prevents a joining node whose WebRTC connection
is slow to open from electing itself leader of its own single-node cluster,
which would otherwise diverge irreconcilably from the cluster it is about
to join (split brain).

### Custom transport

```ts
import { Transport, DandelionMesh } from 'dandelion-mesh';

class MyWebSocketTransport implements Transport {
  // Implement the Transport interface with your own
  // connection management and message passing logic.
  // ...
}

const transport = new MyWebSocketTransport();
const mesh = new DandelionMesh(transport);
```

## High-level architecture

```mermaid
graph TB
    subgraph "dandelion-mesh"
        direction TB
        API["DandelionMesh API<br/><i>sendPublic() · sendPrivate() · on('message')</i>"]

        subgraph layers [" "]
            direction LR
            RAFT["Raft Consensus<br/><i>Leader Election<br/>Log Replication</i>"]
            CRYPTO["Crypto Service<br/><i>RSA-OAEP + AES-GCM<br/>Hybrid Encryption</i>"]
        end

        TRANSPORT["Transport Layer<br/><i>PeerJS (default) · pluggable</i>"]
    end

    API --> RAFT
    API --> CRYPTO
    CRYPTO --> RAFT
    RAFT --> TRANSPORT
    TRANSPORT <-->|WebRTC<br/>Data Channels| TRANSPORT
```

## Low-level architecture

### Message flow

```mermaid
sequenceDiagram
    participant App as Application
    participant Mesh as DandelionMesh
    participant Raft as Raft Leader
    participant Peers as Other Peers

    Note over App,Peers: Public message
    App->>Mesh: sendPublic(data)
    Mesh->>Raft: propose(PublicMessageEntry)
    Raft->>Peers: AppendEntries (log replication)
    Peers-->>Raft: success (majority)
    Raft->>Mesh: committed
    Mesh->>App: on('message', PublicMessage)
    Raft->>Peers: leaderCommit updated
    Note over Peers: Each peer applies & emits 'message'

    Note over App,Peers: Private message
    App->>Mesh: sendPrivate(recipientId, data)
    Mesh->>Mesh: encrypt with recipient's RSA public key
    Mesh->>Raft: propose(EncryptedPrivateMessage)
    Raft->>Peers: AppendEntries (encrypted payload in log)
    Peers-->>Raft: success (majority)
    Note over Peers: Only recipient can decrypt
```

### Leader election

```mermaid
stateDiagram-v2
    [*] --> Follower
    Follower --> Candidate: election timeout<br/>(no heartbeat received)
    Candidate --> Leader: received votes<br/>from majority
    Candidate --> Candidate: election timeout<br/>(split vote)
    Candidate --> Follower: discovered higher term<br/>or current leader
    Leader --> Follower: discovered higher term
    Leader --> Leader: sends heartbeats<br/>to prevent elections
```

### Key Design Decisions

- **Transport abstraction** — The `Transport` interface decouples the mesh from PeerJS. Any P2P transport (WebSocket, libp2p, etc.) can be plugged in by implementing the interface.

- **Raft consensus** — Full implementation per the [Raft paper](https://raft.github.io/raft.pdf):
  - Leader election with randomized timeouts (2000–4000ms default)
  - Log replication with AppendEntries consistency checks; followers that fail the check return
    a conflict index so the leader backs off a whole term at a time instead of one entry per round trip
  - The leader announces a new commit index immediately, so followers apply entries one round trip
    after the leader instead of waiting for the next heartbeat
  - Commitment only for current-term entries (Figure 8 safety)
  - Dynamic membership updates as peers join/leave

- **Three log backends** — `InMemoryRaftLog` for ephemeral sessions, `LocalStorageRaftLog` for peers that need to survive page refreshes and rejoin, and `SessionStorageRaftLog` for per-tab durability that clears when the tab is closed.

- **Hybrid encryption** — Private messages use RSA-OAEP to wrap a random AES-256-GCM key. Public keys are exchanged as Raft log entries, so every peer receives them through the same ordered replication path. All peers see the encrypted log entry, but only the intended recipient can decrypt it.

- **Ordered delivery via Raft** — All messages (public and encrypted private) go through Raft as log entries. Non-leader peers forward proposals to the leader. Once committed, public messages are delivered to all; encrypted messages are decrypted only by the intended recipient. This guarantees total ordering of all events across the cluster.

## Support & Bug Report

If you find any bugs or have suggestions, please feel free to [open an issue](https://github.com/predatorray/dandelion-mesh/issues/new).

## License

This project is licensed under the [MIT License](LICENSE).
