import { common } from '@kit.AbilityKit';
import { webview } from '@kit.ArkWeb';
import { Files } from './Files';

@Entry
@Component
struct Index {
  private controller: webview.WebviewController = new webview.WebviewController();
  private files: Files = new Files(this.getUIContext().getHostContext() as common.UIAbilityContext);

  build() {
    Column() {
      Web({ src: $rawfile('harmony.html'), controller: this.controller })
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .blockNetwork(true)
        .fileAccess(false)
        .javaScriptProxy({
          object: this.files,
          name: 'logLumeFiles',
          methodList: ['accept', 'reset', 'reject', 'begin', 'append'],
          asyncMethodList: ['choose', 'read', 'save'],
          controller: this.controller
        })
        .onOverrideUrlLoading((request) => !request.getRequestUrl().startsWith('resource://rawfile/'))
        .width('100%')
        .layoutWeight(1)
    }
    .width('100%')
    .height('100%')
  }
}
