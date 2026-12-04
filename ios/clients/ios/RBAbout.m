#import "RBAbout.h"
#import "RBLocalize.h"
#import <TargetConditionals.h>

#if TARGET_OS_IOS
#import <UIKit/UIKit.h>

static NSString *RBAboutLocalVersion(void) {
  NSString *ver = [NSBundle.mainBundle objectForInfoDictionaryKey:@"CFBundleShortVersionString"];
  NSString *build = [NSBundle.mainBundle objectForInfoDictionaryKey:@"CFBundleVersion"];
  NSString *v = [ver isKindOfClass:NSString.class] && ver.length ? ver : @"1.0";
  NSString *b = [build isKindOfClass:NSString.class] && build.length ? build : @"";
  return b.length ? [NSString stringWithFormat:@"%@ (%@)", v, b] : v;
}

@interface RBAboutController : UITableViewController
@end

@implementation RBAboutController

- (instancetype)init {
  return [super initWithStyle:UITableViewStyleInsetGrouped];
}

- (void)viewDidLoad {
  [super viewDidLoad];
  self.title = RBL(@"关于与免责声明", @"About & Disclaimer");
  self.navigationController.navigationBar.tintColor = UIColor.labelColor;
  if (self.navigationController.viewControllers.firstObject == self) {
    self.navigationItem.rightBarButtonItem =
        [[UIBarButtonItem alloc] initWithBarButtonSystemItem:UIBarButtonSystemItemClose
                                                      target:self
                                                      action:@selector(close)];
  }
  self.tableView.rowHeight = UITableViewAutomaticDimension;
  self.tableView.estimatedRowHeight = 52.0;
}

- (void)close {
  [self dismissViewControllerAnimated:YES completion:nil];
}

- (NSArray<NSDictionary<NSString *, NSString *> *> *)linkRows {
  return @[
    @{
      @"title" : RBL(@"GitHub 仓库", @"GitHub Repository"),
      @"subtitle" : @"github.com/hongfaqiu/rokbot",
      @"url" : @"https://github.com/hongfaqiu/rokbot",
    },
    @{
      @"title" : RBL(@"问题反馈", @"Issues & Feedback"),
      @"subtitle" : @"github.com/hongfaqiu/rokbot/issues",
      @"url" : @"https://github.com/hongfaqiu/rokbot/issues",
    },
    @{
      @"title" : RBL(@"官方网站", @"Website"),
      @"subtitle" : @"rokbot.cosfoc.com",
      @"url" : @"https://rokbot.cosfoc.com",
    },
    @{
      @"title" : RBL(@"开源许可", @"License"),
      @"subtitle" : RBL(@"RokBot Noncommercial License 1.0 · 仅限个人与非商业使用",
                        @"RokBot Noncommercial License 1.0 · Noncommercial use only"),
      @"url" : @"https://github.com/hongfaqiu/rokbot/blob/main/LICENSE",
    },
    @{
      @"title" : RBL(@"安全报告", @"Security"),
      @"subtitle" : RBL(@"SECURITY.md · 漏洞请私下报告",
                        @"SECURITY.md · Report vulnerabilities privately"),
      @"url" : @"https://github.com/hongfaqiu/rokbot/blob/main/SECURITY.md",
    },
  ];
}

#pragma mark - Table View

- (NSInteger)numberOfSectionsInTableView:(UITableView *)tableView {
  return 3;
}

- (NSInteger)tableView:(UITableView *)tableView numberOfRowsInSection:(NSInteger)section {
  if (section == 0) return 2;
  if (section == 1) return (NSInteger)[self linkRows].count;
  return 2;
}

- (NSString *)tableView:(UITableView *)tableView titleForHeaderInSection:(NSInteger)section {
  if (section == 0) return RBL(@"关于 RokBot", @"About RokBot");
  if (section == 1) return RBL(@"开源与链接", @"Project & Links");
  return RBL(@"免责声明", @"Disclaimer");
}

- (UITableViewCell *)tableView:(UITableView *)tableView cellForRowAtIndexPath:(NSIndexPath *)indexPath {
  if (indexPath.section == 0) {
    if (indexPath.row == 0) {
      UITableViewCell *cell = [[UITableViewCell alloc] initWithStyle:UITableViewCellStyleValue1 reuseIdentifier:nil];
      cell.selectionStyle = UITableViewCellSelectionStyleNone;
      cell.textLabel.text = RBL(@"版本", @"Version");
      cell.detailTextLabel.text = RBAboutLocalVersion();
      return cell;
    }
    UITableViewCell *cell = [[UITableViewCell alloc] initWithStyle:UITableViewCellStyleDefault reuseIdentifier:nil];
    cell.selectionStyle = UITableViewCellSelectionStyleNone;
    cell.textLabel.text = RBL(
        @"部署在你自己服务器上的私有 AI 助手：数据留在本地，模型自主选择，多端随时接力。",
        @"A self-hosted private AI assistant: your data stays local, you choose your own models, and all clients stay in sync.");
    cell.textLabel.numberOfLines = 0;
    cell.textLabel.textColor = UIColor.secondaryLabelColor;
    cell.textLabel.font = [UIFont preferredFontForTextStyle:UIFontTextStyleFootnote];
    return cell;
  }

  if (indexPath.section == 1) {
    NSDictionary<NSString *, NSString *> *item = [self linkRows][(NSUInteger)indexPath.row];
    UITableViewCell *cell = [[UITableViewCell alloc] initWithStyle:UITableViewCellStyleSubtitle reuseIdentifier:nil];
    cell.accessoryType = UITableViewCellAccessoryDisclosureIndicator;
    cell.textLabel.text = item[@"title"];
    cell.detailTextLabel.text = item[@"subtitle"];
    cell.detailTextLabel.textColor = self.view.tintColor;
    cell.detailTextLabel.numberOfLines = 0;
    return cell;
  }

  UITableViewCell *cell = [[UITableViewCell alloc] initWithStyle:UITableViewCellStyleDefault reuseIdentifier:nil];
  cell.selectionStyle = UITableViewCellSelectionStyleNone;
  if (indexPath.row == 0) {
    cell.textLabel.text = RBL(
        @"RokBot 是独立的开源项目，与 xAI、官方 Grok Bot 及 Cursor / Anysphere 没有任何关联，也未获得其认可；Grok、Grok Bot 及相关名称和标志归各自的权利人所有。",
        @"RokBot is an independent open-source project and is not affiliated with or endorsed by xAI, official Grok Bot, or Cursor / Anysphere. Grok, Grok Bot, and related names and marks belong to their respective owners.");
  } else {
    cell.textLabel.text = RBL(
        @"本软件按「现状」（AS IS）提供，不作任何明示或默示担保。本软件仅限个人学习、自托管与非商业用途，使用前请遵守适用法律法规及所接入模型服务商的使用条款。",
        @"This software is provided \"as is\", without warranty of any kind. It is intended for personal, self-hosted, and noncommercial use only. Please comply with applicable laws and your model provider's terms of service.");
  }
  cell.textLabel.numberOfLines = 0;
  cell.textLabel.textColor = UIColor.secondaryLabelColor;
  cell.textLabel.font = [UIFont preferredFontForTextStyle:UIFontTextStyleFootnote];
  return cell;
}

- (void)tableView:(UITableView *)tableView didSelectRowAtIndexPath:(NSIndexPath *)indexPath {
  [tableView deselectRowAtIndexPath:indexPath animated:YES];
  if (indexPath.section != 1) return;
  NSDictionary<NSString *, NSString *> *item = [self linkRows][(NSUInteger)indexPath.row];
  NSURL *url = [NSURL URLWithString:item[@"url"] ?: @""];
  if (!url) return;
  [UIApplication.sharedApplication openURL:url options:@{} completionHandler:nil];
}

@end

void RBShowAboutFrom(UIViewController *presenter) {
  RBAboutController *vc = [RBAboutController new];
  if (presenter.navigationController) {
    [presenter.navigationController pushViewController:vc animated:YES];
    return;
  }
  if (presenter) {
    UINavigationController *nav = [[UINavigationController alloc] initWithRootViewController:vc];
    nav.modalPresentationStyle = UIModalPresentationPageSheet;
    if (@available(iOS 15.0, *)) {
      nav.sheetPresentationController.detents = @[ UISheetPresentationControllerDetent.largeDetent ];
      nav.sheetPresentationController.prefersGrabberVisible = YES;
    }
    [presenter presentViewController:nav animated:YES completion:nil];
    return;
  }
  RBPresentController(vc);
}

void RBShowAbout(void) {
  RBShowAboutFrom(RBTopController());
}

#endif // TARGET_OS_IOS
