#include "PluginProcessor.h"
#include "PluginEditor.h"

namespace
{
    juce::String formatSessionSeconds(double seconds)
    {
        seconds = juce::jmax(0.0, seconds);
        const auto totalSeconds = static_cast<int>(seconds);
        const auto minutes = totalSeconds / 60;
        const auto secs = totalSeconds % 60;
        if (minutes >= 60)
        {
            const auto hours = minutes / 60;
            const auto mins = minutes % 60;
            return juce::String::formatted("%d:%02d:%02d", hours, mins, secs);
        }
        return juce::String::formatted("%02d:%02d", minutes, secs);
    }
}

SplitSheetStudioProcessor::SplitSheetStudioProcessor()
    : juce::AudioProcessor(BusesProperties().withInput("Input", juce::AudioChannelSet::stereo(), true)
                                             .withOutput("Output", juce::AudioChannelSet::stereo(), true))
{
}

const juce::String SplitSheetStudioProcessor::getName() const { return "Split Sheet Studio"; }

void SplitSheetStudioProcessor::prepareToPlay(double, int)
{
    sessionStartMs.store(juce::Time::getMillisecondCounter(), std::memory_order_relaxed);
}

void SplitSheetStudioProcessor::releaseResources() {}

bool SplitSheetStudioProcessor::isBusesLayoutSupported(const BusesLayout& layouts) const
{
    return layouts.getMainInputChannelSet() == layouts.getMainOutputChannelSet();
}

void SplitSheetStudioProcessor::processBlock(juce::AudioBuffer<float>& buffer, juce::MidiBuffer&)
{
    juce::ScopedNoDenormals noDenormals;
    for (int channel = 0; channel < getTotalNumOutputChannels(); ++channel)
    {
        if (channel >= getTotalNumInputChannels())
            buffer.clear(channel, 0, buffer.getNumSamples());
    }

    // Lock-free, allocation-free playhead snapshot for Mark now.
    bool valid = false;
    double seconds = 0.0;
    if (auto* playHead = getPlayHead())
    {
        if (auto position = playHead->getPosition())
        {
            if (auto timeInSeconds = position->getTimeInSeconds())
            {
                seconds = *timeInSeconds;
                valid = true;
            }
        }
    }
    hostPlayheadSeconds.store(seconds, std::memory_order_relaxed);
    hostPlayheadValid.store(valid, std::memory_order_relaxed);

    juce::uint32 expected = 0;
    const auto now = juce::Time::getMillisecondCounter();
    sessionStartMs.compare_exchange_strong(expected, now, std::memory_order_relaxed);
}

juce::AudioProcessorEditor* SplitSheetStudioProcessor::createEditor() { return new SplitSheetStudioEditor(*this); }
bool SplitSheetStudioProcessor::hasEditor() const { return true; }
const juce::String SplitSheetStudioProcessor::getInputChannelName(int channelIndex) const { return juce::String(channelIndex + 1); }
const juce::String SplitSheetStudioProcessor::getOutputChannelName(int channelIndex) const { return juce::String(channelIndex + 1); }
bool SplitSheetStudioProcessor::isInputChannelStereoPair(int) const { return true; }
bool SplitSheetStudioProcessor::isOutputChannelStereoPair(int) const { return true; }
bool SplitSheetStudioProcessor::acceptsMidi() const { return false; }
bool SplitSheetStudioProcessor::producesMidi() const { return false; }
bool SplitSheetStudioProcessor::isMidiEffect() const { return false; }
double SplitSheetStudioProcessor::getTailLengthSeconds() const { return 0.0; }
int SplitSheetStudioProcessor::getNumPrograms() { return 1; }
int SplitSheetStudioProcessor::getCurrentProgram() { return 0; }
void SplitSheetStudioProcessor::setCurrentProgram(int) {}
const juce::String SplitSheetStudioProcessor::getProgramName(int) { return {}; }
void SplitSheetStudioProcessor::changeProgramName(int, const juce::String&) {}

void SplitSheetStudioProcessor::getStateInformation(juce::MemoryBlock& destData)
{
    // Timeline uses its own lock; copy it before taking stateLock so hosts calling
    // this off the message thread never nest the two CriticalSections.
    auto timelineTree = contributionTimeline.toValueTree();

    juce::ValueTree state("SplitSheetStudioState");
    {
        const juce::ScopedLock lock(stateLock);
        state.setProperty("baseUrl", apiClient.getBaseUrl(), nullptr);
        state.setProperty("statusText", statusText, nullptr);
        state.setProperty("userEmail", userEmail, nullptr);
        state.setProperty("displayName", displayName, nullptr);
        state.setProperty("accessToken", accessToken, nullptr);
        state.setProperty("refreshToken", refreshToken, nullptr);
        state.setProperty("themeKey", themeKey, nullptr);
    }
    state.appendChild(timelineTree, nullptr);

    std::unique_ptr<juce::XmlElement> xml(state.createXml());
    copyXmlToBinary(*xml, destData);
}

void SplitSheetStudioProcessor::setStateInformation(const void* data, int sizeInBytes)
{
    std::unique_ptr<juce::XmlElement> xml(getXmlFromBinary(data, sizeInBytes));
    if (xml == nullptr)
        return;

    juce::ValueTree state = juce::ValueTree::fromXml(*xml);
    if (!state.isValid())
        return;

    {
        const juce::ScopedLock lock(stateLock);
        apiClient.setBaseUrl(state["baseUrl"].toString());
        statusText = state["statusText"].toString();
        userEmail = state["userEmail"].toString();
        displayName = state["displayName"].toString();
        accessToken = state["accessToken"].toString();
        refreshToken = state["refreshToken"].toString();
        const auto restoredThemeKey = state["themeKey"].toString();
        themeKey = restoredThemeKey.isNotEmpty() ? restoredThemeKey : "bronze";
    }

    contributionTimeline.fromValueTree(state);
    notifyEditorStateRestored();
}

void SplitSheetStudioProcessor::notifyEditorStateRestored()
{
    juce::MessageManager::callAsync([this]
    {
        if (auto* editor = dynamic_cast<SplitSheetStudioEditor*>(getActiveEditor()))
            editor->reloadFromProcessorState();
    });
}

SplitSheetApiClient& SplitSheetStudioProcessor::getApiClient() { return apiClient; }

ContributionTimelineStore& SplitSheetStudioProcessor::getContributionTimeline()
{
    return contributionTimeline;
}

const ContributionTimelineStore& SplitSheetStudioProcessor::getContributionTimeline() const
{
    return contributionTimeline;
}

juce::String SplitSheetStudioProcessor::getSuggestedMarkTime() const
{
    if (hostPlayheadValid.load(std::memory_order_relaxed))
        return formatSessionSeconds(hostPlayheadSeconds.load(std::memory_order_relaxed));

    const auto start = sessionStartMs.load(std::memory_order_relaxed);
    if (start == 0)
        return "00:00";

    const auto elapsedMs = juce::Time::getMillisecondCounter() - start;
    return formatSessionSeconds(static_cast<double>(elapsedMs) / 1000.0);
}

double SplitSheetStudioProcessor::getHostPlayheadSeconds() const
{
    return hostPlayheadSeconds.load(std::memory_order_relaxed);
}

bool SplitSheetStudioProcessor::hasHostPlayhead() const
{
    return hostPlayheadValid.load(std::memory_order_relaxed);
}

juce::String SplitSheetStudioProcessor::getStatusText() const
{
    const juce::ScopedLock lock(stateLock);
    return statusText;
}

void SplitSheetStudioProcessor::setStatusText(juce::String newStatus)
{
    const juce::ScopedLock lock(stateLock);
    statusText = std::move(newStatus);
}

juce::String SplitSheetStudioProcessor::getUserEmail() const
{
    const juce::ScopedLock lock(stateLock);
    return userEmail;
}

void SplitSheetStudioProcessor::setUserEmail(juce::String newUserEmail)
{
    const juce::ScopedLock lock(stateLock);
    userEmail = std::move(newUserEmail);
}

juce::String SplitSheetStudioProcessor::getDisplayName() const
{
    const juce::ScopedLock lock(stateLock);
    return displayName;
}

void SplitSheetStudioProcessor::setDisplayName(juce::String newDisplayName)
{
    const juce::ScopedLock lock(stateLock);
    displayName = std::move(newDisplayName);
}

juce::String SplitSheetStudioProcessor::getAccessToken() const
{
    const juce::ScopedLock lock(stateLock);
    return accessToken;
}

void SplitSheetStudioProcessor::setAccessToken(juce::String newToken)
{
    const juce::ScopedLock lock(stateLock);
    accessToken = std::move(newToken);
}

juce::String SplitSheetStudioProcessor::getRefreshToken() const
{
    const juce::ScopedLock lock(stateLock);
    return refreshToken;
}

void SplitSheetStudioProcessor::setRefreshToken(juce::String newToken)
{
    const juce::ScopedLock lock(stateLock);
    refreshToken = std::move(newToken);
}

juce::String SplitSheetStudioProcessor::getThemeKey() const
{
    const juce::ScopedLock lock(stateLock);
    return themeKey;
}

void SplitSheetStudioProcessor::setThemeKey(juce::String newThemeKey)
{
    {
        const juce::ScopedLock lock(stateLock);
        themeKey = std::move(newThemeKey);
    }
    updateHostDisplay(ChangeDetails{}.withNonParameterStateChanged(true));
}

bool SplitSheetStudioProcessor::hasSession() const
{
    const juce::ScopedLock lock(stateLock);
    return refreshToken.isNotEmpty() || accessToken.isNotEmpty();
}

void SplitSheetStudioProcessor::clearSession()
{
    const juce::ScopedLock lock(stateLock);
    userEmail.clear();
    displayName.clear();
    accessToken.clear();
    refreshToken.clear();
    statusText = "Ready";
}

juce::AudioProcessor* JUCE_CALLTYPE createPluginFilter()
{
    return new SplitSheetStudioProcessor();
}
