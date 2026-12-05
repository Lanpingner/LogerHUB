import { redirect } from 'next/navigation'
import { currentOperator } from '../../lib/auth'
import { WebSockets } from '../../components/WebSockets'

export default async function WebSocketsPage() {
  if (!(await currentOperator())) redirect('/login')
  return <WebSockets />
}
