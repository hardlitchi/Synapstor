import './assets/design-system.css'
import './assets/app.css'

import { createPinia } from 'pinia'
import { createApp } from 'vue'

import { initApi } from './api'
import App from './App.vue'
import { router } from './router'

/**
 * API（本物か見本か）を先に決めてから画面を作る。
 * 見本は動的 import なので、決まる前に画面が API を呼ぶと api() が投げるため。
 */
async function boot(): Promise<void> {
  await initApi()
  createApp(App).use(createPinia()).use(router).mount('#app')
}

void boot()
