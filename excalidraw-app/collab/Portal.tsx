import { CaptureUpdateAction } from "@excalidraw/excalidraw";
import { trackEvent } from "@excalidraw/excalidraw/analytics";
import { encryptData } from "@excalidraw/excalidraw/data/encryption";
import { newElementWith } from "@excalidraw/element";
import throttle from "lodash.throttle";

import type { UserIdleState } from "@excalidraw/common";
import type { OrderedExcalidrawElement } from "@excalidraw/element/types";
import type {
  OnUserFollowedPayload,
  SocketId,
} from "@excalidraw/excalidraw/types";

import { WS_EVENTS, FILE_UPLOAD_TIMEOUT, WS_SUBTYPES } from "../app_constants";
import { getSyncableElements, isSyncableElement } from "../data";
import { setPresentationSender } from "../presentation/presentationSync";

import type {
  SocketUpdateData,
  SocketUpdateDataSource,
  SyncableExcalidrawElement,
} from "../data";
import type { PresentationMessage } from "../presentation/presentationSync";
import type { TCollabClass } from "./Collab";
import type { SceneDigest } from "./sceneSync";
import type { Socket } from "socket.io-client";

class Portal {
  collab: TCollabClass;
  socket: Socket | null = null;
  socketInitialized: boolean = false; // we don't want the socket to emit any updates until it is fully initialized
  roomId: string | null = null;
  roomKey: string | null = null;
  broadcastedElementVersions: Map<string, number> = new Map();

  constructor(collab: TCollabClass) {
    this.collab = collab;
  }

  open(socket: Socket, id: string, key: string) {
    this.socket = socket;
    this.roomId = id;
    this.roomKey = key;

    // Initialize socket listeners
    this.socket.on("init-room", () => {
      if (this.socket) {
        this.collab.onJoiningRoom();
        this.socket.emit("join-room", this.roomId, { sceneRequests: true });
        trackEvent("share", "room joined");
      }
    });
    // the server picked us to send the scene to somebody who joined
    this.socket.on(
      WS_EVENTS.SCENE_REQUEST,
      async (requestId: string, accept: (accepted: boolean) => void) => {
        const socketId = this.socket?.id;
        accept(this.isOpen());
        if (this.isOpen()) {
          const data = await this.getInitialSceneData();
          // the request is void once we reconnected
          await this._encryptSocketData(data, (encryptedBuffer, iv) => {
            if (this.socket?.id === socketId) {
              this.socket?.emit(
                WS_EVENTS.SCENE_RESPONSE,
                requestId,
                encryptedBuffer,
                iv,
              );
            }
          });
        }
      },
    );
    // servers that don't pick somebody tell everyone
    this.socket.on("new-user", async (socketId: string) => {
      if (this.isOpen()) {
        await this._broadcastSocketData(
          await this.getInitialSceneData(),
          false,
          socketId,
        );
      }
    });
    this.socket.on("room-user-change", (clients: SocketId[]) => {
      this.collab.setCollaborators(clients);
    });

    setPresentationSender(this.broadcastPresentation);

    return socket;
  }

  close() {
    if (!this.socket) {
      return;
    }
    this.queueFileUpload.flush();
    setPresentationSender(null);
    this.socket.close();
    this.socket = null;
    this.roomId = null;
    this.roomKey = null;
    this.socketInitialized = false;
    this.broadcastedElementVersions = new Map();
  }

  isOpen() {
    return !!(
      this.socketInitialized &&
      this.socket &&
      this.roomId &&
      this.roomKey
    );
  }

  async _broadcastSocketData(
    data: SocketUpdateData,
    volatile: boolean = false,
    roomId?: string,
  ) {
    await this._encryptSocketData(data, (encryptedBuffer, iv) => {
      this.socket?.emit(
        volatile ? WS_EVENTS.SERVER_VOLATILE : WS_EVENTS.SERVER,
        roomId ?? this.roomId,
        encryptedBuffer,
        iv,
      );
    });
  }

  private async _encryptSocketData(
    data: SocketUpdateData,
    send: (encryptedBuffer: ArrayBuffer, iv: Uint8Array) => void,
  ) {
    if (this.isOpen()) {
      const json = JSON.stringify(data);
      const encoded = new TextEncoder().encode(json);
      const { encryptedBuffer, iv } = await encryptData(this.roomKey!, encoded);
      send(encryptedBuffer, iv);
    }
  }

  /** others have these versions: no need to send them with the next edit */
  markAsBroadcasted(elements: readonly OrderedExcalidrawElement[]) {
    for (const element of elements) {
      this.broadcastedElementVersions.set(element.id, element.version);
    }
  }

  private async getInitialSceneData() {
    // the server may ask right after passing on an update
    await this.collab.receivedMessagesApplied();
    const elements = getSyncableElements(
      this.collab.getSceneElementsIncludingDeleted(),
    );
    this.markAsBroadcasted(elements);
    this.queueFileUpload();
    return {
      type: WS_SUBTYPES.INIT,
      payload: { elements },
    } as SocketUpdateDataSource["SCENE_INIT"] as SocketUpdateData;
  }

  queueFileUpload = throttle(async () => {
    try {
      await this.collab.fileManager.saveFiles({
        elements: this.collab.excalidrawAPI.getSceneElementsIncludingDeleted(),
        files: this.collab.excalidrawAPI.getFiles(),
      });
    } catch (error: any) {
      if (error.name !== "AbortError") {
        this.collab.excalidrawAPI.updateScene({
          appState: {
            errorMessage: error.message,
          },
        });
      }
    }

    let isChanged = false;
    const newElements = this.collab.excalidrawAPI
      .getSceneElementsIncludingDeleted()
      .map((element) => {
        if (this.collab.fileManager.shouldUpdateImageElementStatus(element)) {
          isChanged = true;
          // this will signal collaborators to pull image data from server
          // (using mutation instead of newElementWith otherwise it'd break
          // in-progress dragging)
          return newElementWith(element, { status: "saved" });
        }
        return element;
      });

    if (isChanged) {
      this.collab.excalidrawAPI.updateScene({
        elements: newElements,
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    }
  }, FILE_UPLOAD_TIMEOUT);

  broadcastScene = async (
    updateType: WS_SUBTYPES.INIT | WS_SUBTYPES.UPDATE,
    elements: readonly OrderedExcalidrawElement[],
    syncAll: boolean,
  ) => {
    if (updateType === WS_SUBTYPES.INIT && !syncAll) {
      throw new Error("syncAll must be true when sending SCENE.INIT");
    }

    if (!this.socket?.connected) {
      // would be sent once we're back, to everyone. We send what the room lacks
      // then (see `onJoiningRoom`), which is less than all of this.
      this.queueFileUpload();
      return;
    }

    // sync out only the elements we think we need to to save bandwidth.
    // periodically we'll resync the whole thing to make sure no one diverges
    // due to a dropped message (server goes down etc).
    const syncableElements = elements.reduce((acc, element) => {
      if (
        (syncAll ||
          !this.broadcastedElementVersions.has(element.id) ||
          element.version > this.broadcastedElementVersions.get(element.id)!) &&
        isSyncableElement(element)
      ) {
        acc.push(element);
      }
      return acc;
    }, [] as SyncableExcalidrawElement[]);

    const data: SocketUpdateDataSource[typeof updateType] = {
      type: updateType,
      payload: {
        elements: syncableElements,
      },
    };

    this.markAsBroadcasted(syncableElements);

    this.queueFileUpload();

    await this._broadcastSocketData(data as SocketUpdateData);
  };

  broadcastSceneCheck = (digest: SceneDigest) => {
    if (this.socket?.id) {
      const data: SocketUpdateDataSource["SCENE_CHECK"] = {
        type: WS_SUBTYPES.CHECK,
        payload: { socketId: this.socket.id as SocketId, digest },
      };
      return this._broadcastSocketData(data as SocketUpdateData);
    }
  };

  /** answers a peer's scene check (only that peer gets it) */
  sendSceneDiff = (
    socketId: SocketId,
    payload: SocketUpdateDataSource["SCENE_DIFF"]["payload"],
  ) => {
    const data: SocketUpdateDataSource["SCENE_DIFF"] = {
      type: WS_SUBTYPES.DIFF,
      payload,
    };
    return this._broadcastSocketData(data as SocketUpdateData, false, socketId);
  };

  broadcastIdleChange = (userState: UserIdleState) => {
    if (this.socket?.id) {
      const data: SocketUpdateDataSource["IDLE_STATUS"] = {
        type: WS_SUBTYPES.IDLE_STATUS,
        payload: {
          socketId: this.socket.id as SocketId,
          userState,
          username: this.collab.state.username,
        },
      };
      return this._broadcastSocketData(
        data as SocketUpdateData,
        true, // volatile
      );
    }
  };

  broadcastPresentation = (
    message: PresentationMessage,
    volatile: boolean,
    /** everyone if not given */
    socketId?: string,
  ) => {
    if (this.socket?.id) {
      const data: SocketUpdateDataSource["PRESENTATION"] = {
        type: WS_SUBTYPES.PRESENTATION,
        payload: {
          socketId: this.socket.id as SocketId,
          username: this.collab.state.username,
          message,
        },
      };
      return this._broadcastSocketData(
        data as SocketUpdateData,
        volatile,
        // (every socket is in a room of its own, too)
        socketId,
      );
    }
  };

  broadcastMouseLocation = (payload: {
    pointer: SocketUpdateDataSource["MOUSE_LOCATION"]["payload"]["pointer"];
    button: SocketUpdateDataSource["MOUSE_LOCATION"]["payload"]["button"];
  }) => {
    if (this.socket?.id) {
      const data: SocketUpdateDataSource["MOUSE_LOCATION"] = {
        type: WS_SUBTYPES.MOUSE_LOCATION,
        payload: {
          socketId: this.socket.id as SocketId,
          pointer: payload.pointer,
          button: payload.button || "up",
          selectedElementIds:
            this.collab.excalidrawAPI.getAppState().selectedElementIds,
          username: this.collab.state.username,
        },
      };

      return this._broadcastSocketData(
        data as SocketUpdateData,
        true, // volatile
      );
    }
  };

  broadcastVisibleSceneBounds = (
    payload: {
      sceneBounds: SocketUpdateDataSource["USER_VISIBLE_SCENE_BOUNDS"]["payload"]["sceneBounds"];
    },
    roomId: string,
  ) => {
    if (this.socket?.id) {
      const data: SocketUpdateDataSource["USER_VISIBLE_SCENE_BOUNDS"] = {
        type: WS_SUBTYPES.USER_VISIBLE_SCENE_BOUNDS,
        payload: {
          socketId: this.socket.id as SocketId,
          username: this.collab.state.username,
          sceneBounds: payload.sceneBounds,
        },
      };

      return this._broadcastSocketData(
        data as SocketUpdateData,
        true, // volatile
        roomId,
      );
    }
  };

  broadcastUserFollowed = (payload: OnUserFollowedPayload) => {
    if (this.socket?.id) {
      this.socket.emit(WS_EVENTS.USER_FOLLOW_CHANGE, payload);
    }
  };
}

export default Portal;
