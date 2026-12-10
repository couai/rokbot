#import <Foundation/Foundation.h>
#import <TargetConditionals.h>
#if TARGET_OS_IOS
#import <UIKit/UIKit.h>
#endif

@class UIViewController;

NS_ASSUME_NONNULL_BEGIN

// Pure Foundation helpers (unit-testable on macOS host and iOS)
FOUNDATION_EXPORT NSString *RBContextFormatTokens(NSInteger tokens);
FOUNDATION_EXPORT NSString *RBContextCardSummary(NSDictionary *_Nullable snapshot, BOOL chinese);

#if TARGET_OS_IOS

// Custom RokBot pill progress bar replacing UIProgressView.
@interface RBContextProgressView : UIView
@property(nonatomic, assign) BOOL indeterminate;
@property(nonatomic, assign) CGFloat progress; // 0..1
@property(nonatomic, strong, nullable) UIColor *fillColor;
@property(nonatomic, strong, nullable) UIColor *trackColor;
@end

// Sand-styled bottom sheet modal replacing UIAlertController for confirmations and full context viewers.
@interface RBContextSheetController : UIViewController
+ (void)showConfirmFrom:(UIViewController *)presenter
                  title:(NSString *)title
                message:(nullable NSString *)message
           confirmTitle:(NSString *)confirmTitle
                 danger:(BOOL)danger
              onConfirm:(void (^)(void))onConfirm;

+ (void)showContentViewerFrom:(UIViewController *)presenter
                        title:(NSString *)title
                         meta:(nullable NSString *)meta
                         body:(NSString *)body;
@end

// Magpie-style CoreGraphics Treemap / Grid context window breakdown chart with compaction threshold tick.
@interface RBContextChartView : UIView
@property(nonatomic, assign) NSInteger mode; // 0 = treemap, 1 = grid
@property(nonatomic, copy, nullable) NSDictionary *snapshot;
@property(nonatomic, copy, nullable) void (^onCategorySelected)(NSString *category);
@end

// Native RokBot Context Window Inspector & Forced Compaction screen.
@interface RBContextViewController : UIViewController
- (instancetype)initWithAgentId:(NSString *)agentId agentName:(nullable NSString *)agentName;
@end

FOUNDATION_EXPORT void RBShowContextForBot(NSString *agentId,
                                           NSString *_Nullable agentName,
                                           UIViewController *_Nullable presenter);
#endif

NS_ASSUME_NONNULL_END
