#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

// ---- Pure Foundation helpers (unit-tested on macOS) ----

// Safely normalizes a string, stripping nil, NSNull, empty, or literal "null"/"undefined".
FOUNDATION_EXPORT NSString *RBMessageDeleteSafeStr(id _Nullable value);

// Parses GET / POST /local/messages/list response into sanitized dictionaries:
// [{id, kind, role, text, timestampMs, senderName}].
FOUNDATION_EXPORT NSArray<NSDictionary *> *RBMessageDeleteParseList(id _Nullable response);

// Matches pressed message text (and optional role) against parsed messages.
FOUNDATION_EXPORT NSDictionary *_Nullable RBMessageDeleteMatchEntry(NSArray<NSDictionary *> *_Nullable messages,
                                                                    NSString *_Nullable touchedText,
                                                                    NSString *_Nullable roleHint);

FOUNDATION_EXPORT BOOL RBMessageDeleteIsMediaSummaryText(NSString *_Nullable text);

FOUNDATION_EXPORT NSDictionary *_Nullable RBMessageDeleteResolveTouchedEntry(NSArray<NSDictionary *> *_Nullable messages,
                                                                             NSString *_Nullable touchedText,
                                                                             BOOL hasMedia,
                                                                             NSString *_Nullable roleHint,
                                                                             NSString *_Nullable aboveText,
                                                                             NSString *_Nullable belowText);

// Builds validated request body {agentId, ids} for POST /local/messages/delete.
// Returns nil when agentId or deduplicated ids (1..200) are empty/invalid.
FOUNDATION_EXPORT NSDictionary *_Nullable RBMessageDeleteRequestBody(NSString *_Nullable agentId,
                                                                     NSArray<NSString *> *_Nullable ids);

// ---- iOS UIKit installation & touch hooks ----
FOUNDATION_EXPORT void RBInstallMessageDelete(void);
FOUNDATION_EXPORT void RBMessageDeleteNoteTouch(id _Nullable touches, id _Nullable event);

NS_ASSUME_NONNULL_END
