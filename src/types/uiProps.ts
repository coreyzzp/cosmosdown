/** 全局共享 UI 组件通用 Props 合同（同名即同义，各组件 extends 对应接口，不重复注释通用字段）。 */

export interface ControllableValueProps<T> {
  /** 当前受控值 */
  value: T;
  /** 值变更回调 */
  onChange: (next: T) => void;
}

export interface OpenableOverlayProps {
  /** 浮层是否打开 */
  open: boolean;
  /** 请求关闭浮层（Esc / 点击遮罩 / 关闭按钮） */
  onClose: () => void;
}

export interface DisableableProps {
  /** 是否禁用交互 */
  disabled?: boolean;
  /** 禁用或只读时向用户展示的具体原因（禁止仅变灰不解释） */
  disabledReason?: string;
}
