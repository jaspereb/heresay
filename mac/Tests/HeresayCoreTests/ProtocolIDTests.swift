import Testing
import HeresayCore

@Suite struct ProtocolIDTests {
    @Test func wholeStringOnly() {
        #expect(ProtocolID.matches("n-abcd1234", ProtocolID.note))
        #expect(!ProtocolID.matches("n-abcd1234\n", ProtocolID.note))
        #expect(!ProtocolID.matches("x\nn-abcd1234", ProtocolID.note))
        #expect(!ProtocolID.matches("n-ABCD1234", ProtocolID.note))
        #expect(ProtocolID.matches("r2-c3", ProtocolID.change))
        #expect(!ProtocolID.matches("r2-c3\n", ProtocolID.change))
    }
}
