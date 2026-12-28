import { Events } from 'discord.js'
import { bridgePairs } from './config'
import { discordClient } from './discordClient'
import { initDiscordToSlack } from './discordToSlack'
import { initSlackToDiscord } from './slackToDiscord'

const initBridge = () => {
  const token = process.env.DISCORD_BOT_TOKEN
  if (!token || bridgePairs.length === 0) {
    console.log('Discord bridge is disabled (no token or no channel pairs)')
    return
  }

  initSlackToDiscord()
  initDiscordToSlack()

  discordClient.once(Events.ClientReady, (client) => {
    console.log(`Discord bridge is running as ${client.user.tag}`)
  })
  discordClient.on(Events.Error, (err) => console.log(err))
  discordClient.login(token).catch((err) => console.log(err))
}

export default initBridge
