
import { sessionObjectName, type PublicSessionId } from "./session-id";

export const SESSION_DIR_PREFIX = "session-dir:";

export function sessionDirKey(publicId: PublicSessionId): string {
  return `${SESSION_DIR_PREFIX}${publicId}`;
}

export type SessionObjectHome = `session-${PublicSessionId}`;

export type SessionDirRecord =
  | {
                                                                                       
      home: "owner";
      kind: "web";
                                                                          
      createdAt: number;
                                                                                           
      orchestrator?: true;
    }
  | {

      home: SessionObjectHome;
      kind: "web";
                                                                                      
      createdAt: number;
                                                             
      orchestrator?: true;
    }
  | {
                                                                          
      home: SessionObjectHome;
      kind: "worker";

      parent?: PublicSessionId;

      createdAt: number;
    }
  | {

      home: SessionObjectHome;
      kind: "automation";
                                                                                            
      createdAt: number;
    };

export type SessionDirEntry =
  | {
      kind: "web";
      publicId: PublicSessionId;
      createdAt: number;
                                                     
      orchestrator?: boolean;

      inObject?: true;
    }
  | {
                                                                                                 
      kind: "worker";
      publicId: PublicSessionId;
                                                                                        
      parent?: PublicSessionId;
      createdAt: number;
    }
  | {

      kind: "automation";
      publicId: PublicSessionId;
      createdAt: number;
    };

export function sessionDirRecord(entry: SessionDirEntry): SessionDirRecord {
  if (entry.kind !== "web") {
    return {
      home: objectHome(entry.publicId),
      kind: entry.kind,
      ...(entry.kind === "worker" && entry.parent !== undefined && { parent: entry.parent }),
      createdAt: entry.createdAt,
    };
  }

  if (entry.inObject === true) {
    return {
      home: objectHome(entry.publicId),
      kind: "web",
      createdAt: entry.createdAt,
      ...(entry.orchestrator === true && { orchestrator: true }),
    };
  }

  return {
    home: "owner",
    kind: "web",
    createdAt: entry.createdAt,
    ...(entry.orchestrator === true && { orchestrator: true }),
  };
}

function objectHome(publicId: PublicSessionId): SessionObjectHome {
  // SAFETY: `sessionObjectName` is the one definition of an object's name, `session-<public id>`,
  // which is exactly this type.
  return sessionObjectName(publicId) as SessionObjectHome;
}
